// A player with no browser: hosts a game, or joins one from its link, in Node, and plays the computer's moves. Its
// WebRTC is node-datachannel's (libdatachannel), so two of these, or one and a browser, on two machines try the one
// thing the tests on one machine can't: a connection between two networks.
//
//   node tools/node-peer.ts host [seats] [page address]
//   node tools/node-peer.ts join '<link>' [name]
// @ts-ignore: the polyfill's types aren't the DOM's.
import { Transport } from 'link-room/transport';
import { RTCPeerConnection as NodePeerConnection } from 'node-datachannel/polyfill';
import {
  defaultRtcConfiguration,
  hostRoom,
  joinRoom,
  publicRendezvous,
  signallerFor,
  readRoomLink,
  roomLink,
} from 'link-room';
import type { Flip } from 'link-room/transport';
import type { Peer } from 'link-room';
import { GameHost } from '../game/host.ts';
import type { HostProtocol } from '../game/protocol.ts';
import { chooseMove } from '../game/shithead.ts';

const [role, ...rest] = process.argv.slice(2),
  RTCPeerConnection = NodePeerConnection as unknown as typeof globalThis.RTCPeerConnection,
  started = Date.now(),
  log = (...parts: unknown[]): void =>
    console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s]`, ...parts),
  onWarning = (error: Error): void => log('warning:', error.message),
  // `RENDEZVOUS=nostr+wss://relay.example,…` meets somewhere other than the public defaults.
  rendezvous = process.env.RENDEZVOUS?.split(',') ?? publicRendezvous,
  // Which kinds of address the connection ended up using, where the implementation will say.
  route = async (peer: Peer): Promise<unknown> => {
    try {
      const stats = [...((await peer.connection.getStats()) as any).values()],
        pair = stats.find((s: any) => s.type === 'candidate-pair' && (s.nominated || s.selected)),
        by = (id: string): any => stats.find((s: any) => s.id === id);

      return pair
        ? { local: by(pair.localCandidateId)?.candidateType, remote: by(pair.remoteCandidateId)?.candidateType }
        : 'not reported';
    } catch (error) {
      return `not reported (${(error as Error).message})`;
    }
  };

if (role === 'host') {
  const seats = Number(rest[0] ?? 2),
    game = new GameHost({ seats, thinking: 200 }),
    room = await hostRoom({
      appId: 'js-shithead',
      signaller: signallerFor(rendezvous),
      rtcConfiguration: defaultRtcConfiguration,
      RTCPeerConnection,
      maxPeers: seats,
      onWarning,
      onPeer: async (peer) => {
        log('a peer connected:', peer.id, await route(peer));
        game.attach(peer);

        peer.onClose(() => log('a peer left:', peer.id));

        // Deal once somebody is in: the seats nobody took are the computer's.
        setTimeout(() => {
          if (!game.started) {
            room.stopListening();
            game.start();
            log('dealt');
          }
        }, 1500);
      },
    });

  console.log(
    roomLink(rest[1] ?? 'http://127.0.0.1:8081/', {
      secret: room.secret,
      host: room.host,
    })
  );
  log('hosting; waiting for a peer');

  const watch = setInterval(() => {
    if (game.game && game.game.winner !== null) {
      log('game over: seat', game.game.winner, 'won at version', game.game.version);
      clearInterval(watch);
      setTimeout(() => {
        room.close();
        game.close();
        process.exit(0);
      }, 1500);
    }
  }, 250);
} else if (role === 'join') {
  const link = readRoomLink(rest[0]);

  if (!link) {
    throw new Error('That is not a room link.');
  }

  const peer = await joinRoom({
      appId: 'js-shithead',
      secret: link.secret,
      host: link.host,
      signaller: signallerFor(link.via.length ? link.via : rendezvous),
      rtcConfiguration: defaultRtcConfiguration,
      RTCPeerConnection,
      onWarning,
      onState: (state) => log(state),
    }),
    transport = new Transport<Flip<HostProtocol>>(peer);

  log('route:', await route(peer));

  let views = 0;

  transport.receive('lobby', ({ you, seats }) =>
    log('lobby: seat', you, 'of', seats.map(({ name, kind }) => `${name || '-'}(${kind})`).join(', '))
  );
  transport.receive('view', (view) => {
    views++;

    if (view.winner !== null) {
      log(`game over after ${views} views: seat ${view.winner} won (I am seat ${view.seat})`);
      peer.close();
      setTimeout(() => process.exit(0), 500);

      return;
    }

    if (view.current === view.seat) {
      transport.request('play', chooseMove(view)).catch((error) => log('play failed:', error.message));
    }
  });
  peer.onClose(() => log('connection closed'));

  await transport.request('hello', { name: rest[1] ?? 'Node' });
} else {
  console.error('node tools/node-peer.ts host [seats] [page address] | join <link> [name]');
  process.exit(1);
}
