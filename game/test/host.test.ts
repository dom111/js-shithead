import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPipePair } from 'link-room';
import { Transport } from 'link-room/transport';
import type { Flip } from 'link-room/transport';
import { GameHost } from '../host.ts';
import type { HostProtocol, Lobby } from '../protocol.ts';
import { chooseMove } from '../shithead.ts';
import type { View } from '../shithead.ts';

type Client = {
  transport: Transport<Flip<HostProtocol>>;
  lobby: Lobby | null;
  views: View[];
  close(): void;
};

const tick = (time = 5): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, time)),
  sit = async (
    host: GameHost,
    name: string,
    member: string | null = null
  ): Promise<Client> => {
    const [near, far] = createPipePair(),
      client: Client = {
        transport: new Transport<Flip<HostProtocol>>(far),
        lobby: null,
        views: [],
        close: () => far.close(),
      };

    host.attach(near, member);

    client.transport.receive('lobby', (lobby) => (client.lobby = lobby));
    client.transport.receive('view', (view) => client.views.push(view));

    await client.transport.request('hello', { name });

    return client;
  },
  // Plays the computer's move for a seat whenever it is that seat's go, until the game is won.
  autoplay = (client: Client): void => {
    client.transport.receive('view', (view) => {
      if (view.winner === null && view.current === view.seat) {
        client.transport.request('play', chooseMove(view)).catch(() => {});
      }
    });
  };

test('seats are given in order, the rest are the computer, and a full table turns people away', async () => {
  const host = new GameHost({ seats: 3, thinking: 0 }),
    ann = await sit(host, 'Ann'),
    bob = await sit(host, 'Bob');

  await tick();

  assert.deepEqual(ann.lobby, {
    you: 0,
    started: false,
    seats: [
      { name: 'Ann', kind: 'human' },
      { name: 'Bob', kind: 'human' },
      { name: '', kind: 'open' },
    ],
  });
  assert.equal(bob.lobby?.you, 1);

  const cat = await sit(host, 'Cat');

  await assert.rejects(sit(host, 'Dan'), /Every seat is taken/);

  cat.close();
  await tick();

  assert.equal(ann.lobby?.seats[2].kind, 'open');

  host.start();
  await tick();

  assert.equal(ann.lobby?.started, true);
  assert.equal(ann.lobby?.seats[2].kind, 'computer');
  await assert.rejects(sit(host, 'Eve'), /already started/);

  host.close();
});

test('a game is played to its end over the transport, and no seat is ever sent what is hidden from it', async () => {
  const host = new GameHost({ seats: 3, thinking: 0 }),
    clients = [await sit(host, 'Ann'), await sit(host, 'Bob')];

  // Everything each seat receives, checked as it arrives against what the host holds at that moment.
  clients.forEach((client, seat) =>
    client.transport.receive('view', (view) => {
      const game = host.game!;

      assert.equal(view.seat, seat);

      if (view.version === game.version) {
        const text = JSON.stringify({ ...view, last: null });

        game
          .hiddenFrom(seat)
          .forEach((card) =>
            assert.ok(!text.includes(`"${card}"`), `${card} leaked to ${seat}`)
          );
      }
    })
  );

  clients.forEach(autoplay);
  host.start();

  while (host.game!.winner === null) {
    await tick();
  }

  await tick();

  clients.forEach(({ views }) => {
    assert.equal(views.at(-1)!.winner, host.game!.winner);
    assert.ok(views.length > 5);
  });

  host.close();
});

test("a seat can't play out of turn, and a player who leaves is played by the computer", async () => {
  const host = new GameHost({ seats: 2, thinking: 0 }),
    ann = await sit(host, 'Ann'),
    bob = await sit(host, 'Bob');

  await assert.rejects(
    bob.transport.request('play', { cards: ['3C'] }),
    /no game/
  );

  host.start();
  await tick();

  const game = host.game!,
    waiting = game.current === 0 ? bob : ann,
    version = game.version;

  assert.deepEqual(
    await waiting.transport.request('play', {
      cards: [game.players[game.current].hand[0]],
    }),
    { ok: false, reason: "It isn't your go." }
  );
  assert.equal(game.version, version);

  // Bob leaves; Ann plays on, and the game still ends.
  bob.close();
  autoplay(ann);
  await tick();

  assert.equal(ann.lobby?.seats[1].kind, 'computer');

  if (game.current === 0) {
    await ann.transport.request('play', chooseMove(ann.views.at(-1)!));
  }

  while (game.winner === null) {
    await tick();
  }

  host.close();
});

test('a host that is closed plays no further', async () => {
  const host = new GameHost({ seats: 3, thinking: 0 }),
    ann = await sit(host, 'Ann');

  host.start();
  await tick();

  const version = host.game!.version;

  host.close();
  await tick(50);

  assert.equal(host.game!.version, version);
  assert.ok(ann.transport.pipe.closed);
});

test('what a seat sends is never trusted to be well formed', async () => {
  const host = new GameHost({ seats: 2, thinking: 0 }),
    ann = await sit(host, 'Ann'),
    anything = ann.transport as any;

  host.start();
  await tick();

  for (const data of [null, 7, { cards: 'AC' }, { cards: [{}], target: 'x' }, { cards: [null, 1] }]) {
    const result = await anything.request('play', data).catch((error: Error) => error);

    assert.ok(result instanceof Error || result.ok === false);
  }

  await assert.rejects(anything.request('hello', null), /already have a seat/);
  assert.equal(host.game!.version, 0);

  host.close();
});

test('a player whose connection goes has their seat back from the computer, and nobody else can have it', async () => {
  const host = new GameHost({ seats: 3, thinking: 60_000 }),
    ann = await sit(host, 'Ann', 'a'),
    bob = await sit(host, 'Bob', 'b');

  host.start();
  await tick();

  bob.close();
  await tick();

  assert.equal(ann.lobby?.seats[1].kind, 'computer');
  assert.equal(ann.lobby?.seats[1].name, 'Bob');

  // Somebody else, and somebody who doesn't say who they are.
  await assert.rejects(sit(host, 'Eve', 'e'), /already started/);
  await assert.rejects(sit(host, 'Eve'), /already started/);
  // The computer that took the seat nobody sat in was never anybody.
  assert.equal(ann.lobby?.seats[2].kind, 'computer');

  const back = await sit(host, 'Robert', 'b');

  await tick();

  assert.equal(back.lobby?.you, 1);
  assert.equal(back.lobby?.started, true);
  assert.deepEqual(ann.lobby?.seats[1], { name: 'Bob', kind: 'human' });
  assert.equal(back.views.at(-1)?.seat, 1);
  assert.deepEqual(back.views.at(-1)?.hand, host.game!.viewFor(1).hand);

  // And the seat is theirs alone: the same member asking again while sitting gets nothing.
  await assert.rejects(sit(host, 'Bobby', 'b'), /already started/);

  host.close();
});
