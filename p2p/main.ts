import { Transport } from 'link-room/transport';
import {
  ConnectionFailed,
  RoomNotFound,
  RoomRefused,
  createPipePair,
  defaultRtcConfiguration,
  hostRoom,
  joinRoom,
  publicRendezvous,
  publicTrackers,
  readRoomLink,
  roomLink,
  signallerFor,
} from 'link-room';
import type { Flip } from 'link-room/transport';
import type {
  HostedRoom,
  JoinState,
  MessagePipe,
  SignallerStatus,
} from 'link-room';
import { GameHost } from '../game/host.ts';
import type { HostProtocol, Lobby } from '../game/protocol.ts';
import { chooseMove, isJoker, value } from '../game/shithead.ts';
import type { CardId, View } from '../game/shithead.ts';

// The page for a game between browsers. Whoever opens it without a room link hosts: their page holds the game and
// gives out the link. Whoever opens the link joins. Both then run the same client, below, over a transport: the
// host's own goes through a pipe in memory to the game on the same page, everyone else's through a data channel.

const APP_ID = 'js-shithead',
  STORE = 'shithead.p2p';

type Child = Node | string | null | undefined | false;

const h = <Tag extends keyof HTMLElementTagNameMap>(
  tag: Tag,
  properties: Partial<HTMLElementTagNameMap[Tag]> & { class?: string } = {},
  ...children: Child[]
): HTMLElementTagNameMap[Tag] => {
  const element = document.createElement(tag),
    { class: className, ...rest } = properties;

  Object.assign(element, rest);

  if (className) {
    element.className = className;
  }

  element.append(...children.filter((child): child is Node | string => !!child));

  return element;
};

const fill = (parent: Element, ...children: Child[]): void =>
  parent.replaceChildren(
    ...children.filter((child): child is Node | string => !!child)
  );

type Settings = {
  name: string;
  // Where to meet, one to a line: trackers, `nostr+` relays, `mqtt+` brokers, or `local` for pages of this browser only.
  rendezvous: string;
  // STUN and TURN servers: addresses one to a line, or a JSON list of `RTCIceServer`s.
  ice: string;
};

const query = new URLSearchParams(location.search),
  defaultIce = (defaultRtcConfiguration.iceServers ?? [])
    .flatMap(({ urls }) => urls)
    .join('\n'),
  stored: Partial<Settings> = (() => {
    try {
      return JSON.parse(localStorage.getItem(STORE) ?? '{}');
    } catch {
      return {};
    }
  })(),
  // The address can set these too, which is how the tests point a page at a tracker of their own.
  settings: Settings = {
    name: query.get('name') ?? stored.name ?? '',
    rendezvous:
      query.get('rendezvous')?.split(',').join('\n') ??
      // What this page used before it knew of anything but trackers is not a choice anyone made.
      (stored.rendezvous === publicTrackers.join('\n')
        ? undefined
        : stored.rendezvous) ??
      publicRendezvous.join('\n'),
    ice:
      query.get('ice')?.split(',').join('\n') ?? stored.ice ?? defaultIce,
  },
  lines = (text: string): string[] =>
    text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  rtcConfiguration = (): RTCConfiguration => {
    const text = settings.ice.trim();

    if (text === '' || text === 'none') {
      return { iceServers: [] };
    }

    if (text.startsWith('[')) {
      return { iceServers: JSON.parse(text) };
    }

    return { iceServers: [{ urls: lines(text) }] };
  };

const app = document.getElementById('app')!,
  link = readRoomLink(location.href),
  status = h('p', { class: 'status', id: 'status' }),
  warnings = h('p', { class: 'note warning', id: 'warnings' }),
  say = (text: string): void => {
    status.textContent = text;
  },
  // One meeting place dropping is nothing to a player while another is there, so it goes to the console.
  warn = (error: Error): void => console.warn(error.message),
  meeting = ({ failing, total }: SignallerStatus): void => {
    warnings.textContent =
      failing === total
        ? "Can't reach anywhere to meet other players just now, so nobody can join. Still trying…"
        : '';
  };

// What a test reads to see what this page was sent.
const record: {
  views: View[];
  lobby: Lobby | null;
  host: GameHost | null;
  connection: RTCPeerConnection | null;
} = { views: [], lobby: null, host: null, connection: null };

(globalThis as any).__shithead = record;

const card = (id: CardId | null, small = false): HTMLDivElement => {
    const element = h('div', {
      class: `card${id ? '' : ' back'}${small ? ' small' : ''}`,
    });

    if (id) {
      element.style.backgroundImage = `url(cards/${id}.png)`;
      element.dataset.card = id;
      element.title = id;
    }

    return element;
  },
  backs = (count: number, small = false): HTMLDivElement[] =>
    new Array(count).fill(0).map(() => card(null, small));

const play = (
  transport: Transport<Flip<HostProtocol>>,
  pipe: MessagePipe,
  // With no room, the host is playing the computer alone, and nothing is connected to anything.
  hosting: { host: GameHost; room?: HostedRoom; address?: string } | null
): void => {
  const seats = h('ul', { class: 'seats', id: 'seats' }),
    table = h('div', { id: 'table' }),
    controls = h('div', { class: 'row' }),
    auto = h('input', { type: 'checkbox', id: 'auto' }),
    chosen: Set<CardId> = new Set();

  let lobby: Lobby | null = null,
    view: View | null = null,
    target: number | undefined;

  auto.checked = query.has('auto');

  const start = h(
    'button',
    {
      id: 'start',
      onclick: () => {
        hosting!.room?.stopListening();
        hosting!.host.start();
      },
    },
    'Deal'
  );

  const send = (cards: CardId[], to?: number): void => {
    chosen.clear();

    transport.request('play', { cards, target: to }).then(
      (result) => {
        if (!result.ok) {
          say(result.reason);
        }
      },
      (error) => say(error.message)
    );
  };

  const render = (): void => {
    seats.replaceChildren(
      ...(lobby?.seats ?? []).map(({ name, kind }, seat) =>
        h(
          'li',
          {},
          kind === 'open'
            ? 'Waiting for someone to join…'
            : `${name}${kind === 'computer' ? ' (computer)' : ''}${
                seat === lobby!.you ? ' (you)' : ''
              }`
        )
      )
    );

    start.hidden = !hosting || (view !== null && view.winner === null);
    start.textContent = view ? 'Deal again' : 'Deal';

    if (!view) {
      table.replaceChildren();
      controls.replaceChildren(start);

      return;
    }

    const current = view,
      mine = current.current === current.seat && current.winner === null,
      joker = [...chosen].some(isJoker) && current.players.length > 2;

    say(
      current.winner !== null
        ? current.winner === current.seat
          ? 'You won!'
          : `${current.players[current.winner].name} won.`
        : mine
        ? 'Your go.'
        : `Waiting for ${current.players[current.current].name}…`
    );

    const hand = h(
      'div',
      { class: 'cards', id: 'hand' },
      ...[...current.hand]
        .sort((a, b) => value(a) - value(b))
        .map((id) => {
          const button = h('button', {
            class: `card${chosen.has(id) ? ' chosen' : ''}`,
            title: id,
            disabled: !mine,
            onclick: () => {
              chosen.has(id) ? chosen.delete(id) : chosen.add(id);
              render();
            },
          });

          button.style.backgroundImage = `url(cards/${id}.png)`;
          button.dataset.card = id;

          return button;
        })
    );

    table.replaceChildren(
      h(
        'div',
        { class: 'piles' },
        h(
          'div',
          {},
          h('div', { class: 'pile-title' }, `Deck: ${current.deck}`),
          h('div', { class: 'cards' }, ...backs(Math.min(current.deck, 1)))
        ),
        h(
          'div',
          {},
          h('div', { class: 'pile-title' }, `Pile: ${current.discard.length}`),
          h(
            'div',
            { class: 'cards fan', id: 'pile' },
            ...current.discard.slice(-6).map((id) => card(id))
          )
        ),
        h('div', {}, h('div', { class: 'pile-title' }, `Burnt: ${current.burnt}`))
      ),
      ...current.players.map((player, seat) =>
        h(
          'div',
          {
            class: `player${seat === current.current ? ' current' : ''}`,
          },
          h(
            'div',
            { class: 'player-name' },
            `${player.name}${seat === current.seat ? ' (you)' : ''}`
          ),
          h(
            'div',
            { class: 'cards' },
            ...player.faceUp.map((id) => card(id, true)),
            ...backs(player.faceDown, true),
            ...(seat === current.seat ? [] : backs(player.hand, true))
          )
        )
      ),
      h('h2', {}, 'Your hand'),
      hand
    );

    const give = h(
      'select',
      {
        id: 'target',
        onchange: () => {
          target = Number(give.value);
        },
      },
      ...current.players
        .map((player, seat) => ({ player, seat }))
        .filter(({ seat }) => seat !== current.seat)
        .map(({ player, seat }) =>
          h('option', { value: String(seat) }, `Give it to ${player.name}`)
        )
    );

    if (target !== undefined) {
      give.value = String(target);
    }

    fill(
      controls,
      h(
        'button',
        {
          id: 'play',
          disabled: !mine || chosen.size === 0,
          onclick: () =>
            send([...chosen], joker ? Number(give.value) : undefined),
        },
        'Play'
      ),
      joker && give,
      h('label', { class: 'row' }, auto, 'Play for me'),
      start
    );
  };

  transport.receive('lobby', (data) => {
    lobby = record.lobby = data;

    if (!data.started) {
      say(
        !hosting
          ? 'You are in. Waiting for the host to deal…'
          : hosting.room
          ? 'Send the link to whoever you want to play. Seats nobody takes are played by the computer.'
          : ''
      );
    }

    render();
  });

  transport.receive('view', (data) => {
    view = data;
    record.views.push(data);

    render();

    // Their own go, played as the computer would, for anyone who would rather watch.
    if (auto.checked && data.winner === null && data.current === data.seat) {
      setTimeout(() => {
        if (view === data) {
          const move = chooseMove(data);

          send(move.cards, move.target);
        }
      }, 150);
    }
  });

  auto.onchange = (): void => {
    if (view && auto.checked && view.current === view.seat) {
      const move = chooseMove(view);

      send(move.cards, move.target);
    }
  };

  // A page that is closed says so, where it gets the chance: otherwise the other end only learns it from silence.
  addEventListener('pagehide', () => (hosting ? hosting.room?.close() : pipe.close()));

  pipe.onClose(() => {
    if (!hosting) {
      say('The connection to the host has gone, and the game with it.');
    }
  });

  const address = hosting?.address
    ? h('input', { type: 'text', id: 'link', readOnly: true, value: hosting.address })
    : null;

  fill(
    app,
    h('h1', {}, 'Shithead'),
    address &&
      hosting &&
      h(
        'div',
        { class: 'row' },
        address,
        h(
          'button',
          {
            onclick: () => {
              navigator.clipboard?.writeText(address.value);
              address!.select();
            },
          },
          'Copy link'
        )
      ),
    status,
    warnings,
    seats,
    table,
    controls
  );

  transport.request('hello', { name: settings.name }).then(
    () => {
      // Against the computer there is nobody to wait for.
      if (hosting && !hosting.room) {
        hosting.host.start();
      }
    },
    (error) => say(error.message)
  );
};

const setup = (): void => {
  const name = h('input', { type: 'text', id: 'name', value: settings.name, maxLength: 24 }),
    seats = h(
      'select',
      { id: 'seats-count' },
      ...[2, 3, 4, 5].map((count) =>
        h('option', { value: String(count) }, `${count} players`)
      )
    ),
    rendezvous = h('textarea', { id: 'rendezvous', value: settings.rendezvous }),
    ice = h('textarea', { id: 'ice', value: settings.ice }),
    go = h('button', { id: 'go' }, link ? 'Join the game' : 'Play with friends'),
    solo = h('button', { id: 'solo' }, 'Play against the computer');

  // Every other seat is the computer's, and nothing leaves this page: no rendezvous, no STUN and no connection.
  solo.onclick = (): void => {
    settings.name = name.value.trim();

    const host = new GameHost({ seats: Number(seats.value) }),
      [near, far] = createPipePair();

    record.host = host;
    host.attach(near);

    play(new Transport<Flip<HostProtocol>>(far), far, { host });
  };

  seats.value = query.get('seats') ?? '3';

  go.onclick = async (): Promise<void> => {
    settings.name = name.value.trim();
    settings.rendezvous = rendezvous.value;
    settings.ice = ice.value;

    try {
      // What the address set is for this visit only: a link mustn't be able to change what is kept.
      localStorage.setItem(
        STORE,
        JSON.stringify({
          name: settings.name,
          rendezvous: query.has('rendezvous') ? stored.rendezvous : settings.rendezvous,
          ice: query.has('ice') ? stored.ice : settings.ice,
        })
      );
    } catch {
      // Nowhere to keep them: they are asked for again next time.
    }

    go.disabled = true;
    warnings.textContent = '';

    try {
      if (link) {
        // A link that says where to meet is believed over this page's own settings: the host chose it.
        const addresses = link.via.length ? link.via : lines(settings.rendezvous);

        const peer = await joinRoom({
          appId: APP_ID,
          secret: link.secret,
          host: link.host,
          signaller: signallerFor(addresses),
          rtcConfiguration: rtcConfiguration(),
          onWarning: warn,
          onStatus: meeting,
          onState: (state: JoinState) =>
            say(
              {
                finding: 'Looking for the host…',
                connecting: 'Found the host. Connecting…',
                connected: 'Connected.',
              }[state]
            ),
        });

        record.connection = peer.connection;

        play(new Transport<Flip<HostProtocol>>(peer), peer, null);

        return;
      }

      const addresses = lines(settings.rendezvous),
        host = new GameHost({ seats: Number(seats.value) }),
        [near, far] = createPipePair(),
        room = await hostRoom({
          appId: APP_ID,
          signaller: signallerFor(addresses),
          rtcConfiguration: rtcConfiguration(),
          maxPeers: Number(seats.value) - 1,
          onPeer: (peer) => host.attach(peer),
          onWarning: warn,
          onStatus: meeting,
        });

      record.host = host;
      host.attach(near);

      play(new Transport<Flip<HostProtocol>>(far), far, {
        host,
        room,
        // Only the page's own address: what this host set in its query is its own business, not its guests'.
        address: roomLink(location.origin + location.pathname, {
          secret: room.secret,
          host: room.host,
          // Only where it differs from what a page would use by itself, to keep the link short.
          via:
            addresses.join() === publicRendezvous.join() ? [] : addresses,
        }),
      });
    } catch (error) {
      go.disabled = false;

      say(
        error instanceof RoomNotFound
          ? 'Nobody answered. The link may be wrong, or the host may have closed the page.'
          : error instanceof ConnectionFailed && error.sameNetwork
          ? 'The host is there, but you couldn\'t be connected directly. You seem to be on the same network as the host, and some networks won\'t connect two of their own devices this way. It may work with one of you on another network (mobile data, say), or with a TURN server under Connection.'
          : error instanceof ConnectionFailed
          ? "The host is there, but your two networks wouldn't connect directly. Another network (a phone's hotspot, say) may work, or a TURN server under Connection."
          : error instanceof RoomRefused
          ? 'That game is full.'
          : (error as Error).message
      );

      // What was tried, for whoever is working out why.
      if (error instanceof ConnectionFailed && error.tried.length) {
        warnings.textContent = ['What was tried:', ...error.tried].join('\n');
      }
    }
  };

  fill(
    app,
    h('h1', {}, link ? 'Join a game of Shithead' : 'Shithead'),
    link &&
      h(
        'p',
        { class: 'note' },
        "This game is hosted in another player's browser. They run the game, so they could change it."
      ),
    h('label', { htmlFor: 'name' }, 'Your name'),
    name,
    !link && h('label', { htmlFor: 'seats-count' }, 'Players'),
    !link && seats,
    h('div', { class: 'row' }, !link && solo, go),
    status,
    warnings,
    h(
      'details',
      {},
      h('summary', {}, 'Connection'),
      h(
        'p',
        { class: 'note' },
        'Players find each other through a rendezvous, which passes two sealed messages and then drops out, and learn their own public addresses from a STUN server. Both see your IP address, and neither sees the game.'
      ),
      !link?.via.length &&
        h(
          'label',
          { htmlFor: 'rendezvous' },
          'Where to meet, one to a line: a WebSocket tracker, a Nostr relay as nostr+wss://…, an MQTT broker as mqtt+wss://…, or "local" for this browser only'
        ),
      !link?.via.length && rendezvous,
      h(
        'label',
        { htmlFor: 'ice' },
        'STUN and TURN servers: one to a line, "none", or a JSON list of RTCIceServer'
      ),
      ice
    )
  );
};

setup();
