# link-room

Rooms between browsers, joined by a link, over WebRTC data channels. One page hosts; the others join it and get a
connection straight to the host. There is no server to run.

This isn't published yet: it lives here so it can be tried, and is written to be lifted into a repository of its own.
It is written for browsers. It runs in Node too if you pass in an `RTCPeerConnection`, which is not tested beyond
this repository's tools.

```ts
import {
  TrackerSignaller,
  hostRoom,
  joinRoom,
  publicTrackers,
  readRoomLink,
  roomLink,
} from 'link-room';
import { Transport } from 'link-room/transport';

const signaller = new TrackerSignaller(publicTrackers);

// The host
const room = await hostRoom({
  appId: 'my-game',
  signaller,
  onPeer: (peer) => {
    const transport = new Transport(peer);

    transport.answer('hello', ({ name }) => ({ welcome: name }));
  },
});

showToPlayer(roomLink(location.href, { secret: room.secret, host: room.host }));

// Whoever opens the link
const { secret, host: hostId } = readRoomLink(location.href)!,
  host = new Transport(
    await joinRoom({ appId: 'my-game', secret, host: hostId, signaller })
  );

await host.request('hello', { name: 'Kit' }); // { welcome: 'Kit' }
```

## How it works

- **The link** carries a random secret in its fragment, which is never sent to the page's server. A topic to meet
  under and an encryption key are derived from it with HKDF.
- **A signaller** carries one message each way so the two browsers can connect. `TrackerSignaller` uses WebTorrent
  WebSocket trackers, public or your own (`npx bittorrent-tracker --ws`); `BroadcastChannelSignaller` reaches other tabs
  of the same browser, for trying things out. Anything with `listen` and `offer` can stand in.
- **Offers and answers are sealed** with the link's key before a signaller sees them, so it can't read them or swap
  the keys in them, and needn't be trusted.
- **The host signs its answers** with a key of its own, which the link names. Everyone the link was given to has the
  room's key, so without this any of them could answer a newcomer in the host's place.
- **The connection** is direct, using the STUN servers in `rtcConfiguration` (two public ones unless you give your
  own, and TURN servers go in the same place).
- **A peer is a `MessagePipe`:** whole messages, in order. Messages are framed to 16 KiB and held back while the
  channel is full, and a peer that sends one larger than 16 MiB is cut off.
- **`Transport`**, from `link-room/transport`, adds named channels and requests with replies over any pipe, including `createPipePair()`'s
  in-memory one, which is how a host treats its own player like any other.

## Options

| Option             | On                     | Default            |                                                                    |
| ------------------ | ---------------------- | ------------------ | ------------------------------------------------------------------ |
| `appId`            | both                   | required           | Keeps your rooms apart from other applications' on one rendezvous  |
| `signaller`        | both                   | required           | Where to meet                                                      |
| `rtcConfiguration` | both                   | public STUN        | Passed to `RTCPeerConnection`: `iceServers` for STUN and TURN      |
| `codec`            | both                   | JSON               | How a message becomes bytes                                        |
| `gatherTimeout`    | both                   | 4000 ms            | How long to wait for ICE candidates before sending what there is   |
| `connectTimeout`   | both                   | 30 000 ms          | How long a connection may take once answered                       |
| `secret`           | `hostRoom`, `joinRoom` | a new one, to host | The room                                                           |
| `host`             | `joinRoom`             | required           | The id of the host's key, from the link                            |
| `identity`         | `hostRoom`             | a new one          | The host's signing key: keep it for old links to go on working     |
| `maxPeers`         | `hostRoom`             | no limit           | Later joiners get `RoomRefused`                                    |
| `holdTimeout`      | `hostRoom`             | 10 000 ms          | How long a connection still being made keeps its place when full   |
| `timeout`          | `joinRoom`             | 60 000 ms          | How long to look for the host before `RoomNotFound`                |
| `signal`           | `joinRoom`             |                    | An `AbortSignal` to give up with                                   |

`joinRoom` rejects with `RoomNotFound` (nobody answered), `ConnectionFailed` (the host answered, and the two networks
wouldn't connect: some won't without a TURN server) or `RoomRefused`.

## What it doesn't do

- **Get through every NAT.** With STUN alone some pairs of networks can't connect. Give it a TURN server if you have
  one.
- **Stop the host cheating.** The host's page holds whatever it holds.
- **Keep out anyone who has the link.** The link is the invitation: whoever has it can join, until the room is full
  or stops listening. They can also keep others out of a room with a limit, by taking its places or by asking for
  them without end, and can see the addresses of those who join later. A room that has to shut somebody out needs a
  new link.
- **Notice a vanished peer quickly.** A page that closes cleanly says so; one that is killed is noticed when ICE gives
  up, tens of seconds later. Send your own heartbeat if that matters.
- **Connect joiners to each other.** It is a star, with the host in the middle.

The reasoning, with its sources, is in
[civ-clone/web-renderer's `docs/network-play.md`](https://github.com/civ-clone/web-renderer/blob/main/docs/network-play.md).
