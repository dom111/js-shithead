# peer-room

Rooms between browsers, joined by a link, over WebRTC data channels. One page hosts; the others join it and get a
connection straight to the host. There is no server to run.

`peer-room` is a working name. This isn't published: it lives here so it can be tried, and is written to be lifted
into a repository of its own.

```ts
import {
  TrackerSignaller,
  Transport,
  hostRoom,
  joinRoom,
  publicTrackers,
  readRoomLink,
  roomLink,
} from 'peer-room';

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

showToPlayer(roomLink(location.href, { secret: room.secret }));

// Whoever opens the link
const { secret } = readRoomLink(location.href)!,
  host = new Transport(await joinRoom({ appId: 'my-game', secret, signaller }));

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
- **The connection** is direct, using the STUN servers in `rtcConfiguration` (two public ones unless you give your
  own, and TURN servers go in the same place).
- **A peer is a `MessagePipe`:** whole messages of any size, in order. Messages are framed to 16 KiB and held back
  while the channel is full.
- **`Transport`** adds named channels and requests with replies over any pipe, including `createPipePair()`'s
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
| `maxPeers`         | `hostRoom`             | no limit           | Later joiners get `RoomRefused`                                    |
| `timeout`          | `joinRoom`             | 60 000 ms          | How long to look for the host before `RoomNotFound`                |
| `signal`           | `joinRoom`             |                    | An `AbortSignal` to give up with                                   |

`joinRoom` rejects with `RoomNotFound` (nobody answered), `ConnectionFailed` (the host answered, and the two networks
wouldn't connect: some won't without a TURN server) or `RoomRefused`.

## What it doesn't do

- **Get through every NAT.** With STUN alone some pairs of networks can't connect. Give it a TURN server if you have
  one.
- **Stop the host cheating.** The host's page holds whatever it holds.
- **Notice a vanished peer quickly.** A page that closes cleanly says so; one that is killed is noticed when ICE gives
  up, tens of seconds later. Send your own heartbeat if that matters.
- **Connect joiners to each other.** It is a star, with the host in the middle.

The reasoning, with its sources, is in
[civ-clone/web-renderer's `docs/network-play.md`](https://github.com/civ-clone/web-renderer/blob/main/docs/network-play.md).
