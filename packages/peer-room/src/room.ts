import type { Codec, MessagePipe } from './pipe.ts';
import { FramedPipe } from './framing.ts';
import { createRoomSecret, deriveRoomKeys, seal, unseal } from './link.ts';
import type { Signaller } from './signalling/Signaller.ts';

// A room: one host, and the peers that have joined it, each on a data channel of its own to the host (a star).
//
// Joining goes: the joiner makes an offer, seals it with the room's key and gives it to the signaller; the host
// unseals it, answers, and seals the answer back. Each side waits for its ICE candidates to be gathered before it
// sends, so the whole description crosses in one message each way and a signaller has only to carry two strings
// (regular ICE, not trickle ICE, which RFC 8838 adds).
//
// The seal is what makes the connection safe from the signaller. A WebRTC connection is as trustworthy as the
// fingerprints in the descriptions that set it up (RFC 8827 §4.1), and whoever carries those could swap them (§9.1). Sealed
// with a key only the link's holders have, they arrive as sent or not at all.

/** The STUN servers used when none are given: public ones, with no promise that they stay up. */
export const defaultRtcConfiguration: RTCConfiguration = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
  ],
};

export type RoomOptions = {
  /** Keeps this application's rooms apart from any other's: the same on the host and on those who join. */
  appId: string;
  signaller: Signaller;
  /** Passed to each `RTCPeerConnection`: `iceServers` is where STUN and TURN servers are named. */
  rtcConfiguration?: RTCConfiguration;
  codec?: Codec;
  /** How long to wait for ICE candidates before sending what has been gathered, in milliseconds. */
  gatherTimeout?: number;
  /** How long a connection may take to open once the offer has been answered, in milliseconds. */
  connectTimeout?: number;
  onWarning?: (error: Error) => void;
  /** An `RTCPeerConnection` to use in place of the global one. */
  RTCPeerConnection?: typeof RTCPeerConnection;
};

export interface Peer extends MessagePipe {
  /** One connection's name, made by the peer that joined: not an identity. */
  readonly id: string;
  readonly connection: RTCPeerConnection;
}

export type HostedRoom = {
  readonly secret: string;
  readonly peers: ReadonlySet<Peer>;
  /** Stops new peers finding the room. Those already in it stay connected. */
  stopListening(): void;
  /** Stops listening and closes every peer. */
  close(): void;
};

/** Nobody answered: the link is wrong, or the host has gone. */
export class RoomNotFound extends Error {
  override name = 'RoomNotFound';
}

/** The host answered, and no connection could be made between the two networks. */
export class ConnectionFailed extends Error {
  override name = 'ConnectionFailed';
}

/** The host answered, and would not let this peer in. */
export class RoomRefused extends Error {
  override name = 'RoomRefused';
  readonly reason: string;

  constructor(reason: string) {
    super(`The room refused the connection: ${reason}.`);

    this.reason = reason;
  }
}

type SealedOffer = { v: 1; id: string; sdp: string };
type SealedAnswer = { v: 1; id: string; sdp?: string; refused?: string };

const isOffer = (value: unknown): value is SealedOffer =>
    typeof value === 'object' &&
    value !== null &&
    (value as SealedOffer).v === 1 &&
    typeof (value as SealedOffer).id === 'string' &&
    typeof (value as SealedOffer).sdp === 'string',
  isAnswer = (value: unknown): value is SealedAnswer =>
    typeof value === 'object' &&
    value !== null &&
    (value as SealedAnswer).v === 1 &&
    typeof (value as SealedAnswer).id === 'string';

// Resolves once every candidate has been gathered, or `timeout` has passed: a STUN server that doesn't answer would
//  otherwise hold the description back for as long as the browser keeps trying it.
const gathered = (
  connection: RTCPeerConnection,
  timeout: number
): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => {
        clearTimeout(timer);
        connection.removeEventListener('icegatheringstatechange', check);
        resolve();
      },
      check = (): void => {
        if (connection.iceGatheringState === 'complete') {
          done();
        }
      },
      timer = setTimeout(done, timeout);

    connection.addEventListener('icegatheringstatechange', check);
    check();
  });

class RoomPeer extends FramedPipe implements Peer {
  readonly id: string;
  readonly connection: RTCPeerConnection;

  constructor(
    id: string,
    connection: RTCPeerConnection,
    channel: RTCDataChannel,
    codec?: Codec
  ) {
    super(channel, { codec });

    this.id = id;
    this.connection = connection;

    // A channel doesn't always hear that its connection has gone: a peer whose machine vanished leaves it open.
    connection.addEventListener('connectionstatechange', () => {
      if (['failed', 'closed'].includes(connection.connectionState)) {
        this.close();
      }
    });
  }

  override close(): void {
    super.close();
    this.connection.close();
  }
}

// One channel, agreed by both sides beforehand rather than announced by one of them: ordered and reliable, which is
//  what a data channel is unless asked otherwise (RFC 8832 §5.1, `DATA_CHANNEL_RELIABLE`).
const openChannel = (connection: RTCPeerConnection): RTCDataChannel =>
  connection.createDataChannel('peer-room', { negotiated: true, id: 0 });

const opened = (channel: RTCDataChannel, timeout: number): Promise<boolean> =>
  new Promise((resolve) => {
    if (channel.readyState === 'open') {
      resolve(true);

      return;
    }

    const timer = setTimeout(() => resolve(false), timeout);

    channel.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(true);
    });
    channel.addEventListener('close', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });

/** Opens a room and listens for peers until it is closed. With no `secret`, a new one is made. */
export const hostRoom = async ({
  appId,
  signaller,
  secret = createRoomSecret(),
  maxPeers = Infinity,
  onPeer,
  rtcConfiguration = defaultRtcConfiguration,
  codec,
  gatherTimeout = 4000,
  connectTimeout = 30_000,
  onWarning,
  RTCPeerConnection: PeerConnection = globalThis.RTCPeerConnection,
}: RoomOptions & {
  secret?: string;
  /** How many peers may be in the room at once, counting those still connecting. */
  maxPeers?: number;
  onPeer: (peer: Peer) => void;
}): Promise<HostedRoom> => {
  const { topic, key } = await deriveRoomKeys(appId, secret),
    peers: Set<Peer> = new Set(),
    // The answer to each offer, by the offer's id: a joiner says its offer again until it hears back, and through
    //  every tracker, and each of those must get the one answer.
    answers: Map<string, Promise<string>> = new Map();

  let connecting = 0;

  const accept = async ({ id, sdp }: SealedOffer): Promise<string> => {
    if (peers.size + connecting >= maxPeers) {
      return seal(key, 'answer', {
        v: 1,
        id,
        refused: 'full',
      } satisfies SealedAnswer);
    }

    connecting++;

    const connection = new PeerConnection(rtcConfiguration),
      channel = openChannel(connection);

    try {
      await connection.setRemoteDescription({ type: 'offer', sdp });
      await connection.setLocalDescription(await connection.createAnswer());
      await gathered(connection, gatherTimeout);
    } catch (error) {
      connecting--;
      connection.close();

      throw error;
    }

    opened(channel, connectTimeout).then((open) => {
      connecting--;

      if (!open) {
        connection.close();

        return;
      }

      const peer = new RoomPeer(id, connection, channel, codec);

      peers.add(peer);
      peer.onClose(() => peers.delete(peer));

      onPeer(peer);
    });

    return seal(key, 'answer', {
      v: 1,
      id,
      sdp: connection.localDescription!.sdp,
    } satisfies SealedAnswer);
  };

  const session = signaller.listen(
    topic,
    async (sealed) => {
      const offer = await unseal(key, 'offer', sealed);

      // Not sealed with this room's key: somebody else's, or a tracker's own traffic.
      if (!isOffer(offer)) {
        return null;
      }

      if (!answers.has(offer.id)) {
        answers.set(offer.id, accept(offer));

        setTimeout(() => answers.delete(offer.id), 5 * 60_000);
      }

      return answers.get(offer.id)!;
    },
    { onWarning }
  );

  return {
    secret,
    peers,
    stopListening: () => session.close(),
    close: () => {
      session.close();
      [...peers].forEach((peer) => peer.close());
    },
  };
};

export type JoinState = 'finding' | 'connecting' | 'connected';

/**
 * Joins the room `secret` names, and resolves with the host once the connection is open. It rejects with
 * `RoomNotFound` when nobody answers within `timeout`, `ConnectionFailed` when the host answers and the two can't be
 * connected, and `RoomRefused` when the host says no.
 */
export const joinRoom = async ({
  appId,
  signaller,
  secret,
  timeout = 60_000,
  offerLifetime = 20_000,
  signal,
  onState,
  rtcConfiguration = defaultRtcConfiguration,
  codec,
  gatherTimeout = 4000,
  connectTimeout = 30_000,
  onWarning,
  RTCPeerConnection: PeerConnection = globalThis.RTCPeerConnection,
}: RoomOptions & {
  secret: string;
  /** How long to look for the host before giving up, in milliseconds. */
  timeout?: number;
  /** How long one offer is tried before a new one is made, as the addresses in it go stale, in milliseconds. */
  offerLifetime?: number;
  signal?: AbortSignal;
  onState?: (state: JoinState) => void;
}): Promise<Peer> => {
  const { topic, key } = await deriveRoomKeys(appId, secret),
    deadline = Date.now() + timeout;

  onState?.('finding');

  for (;;) {
    signal?.throwIfAborted();

    const connection = new PeerConnection(rtcConfiguration),
      channel = openChannel(connection),
      id = crypto.randomUUID();

    await connection.setLocalDescription(await connection.createOffer());
    await gathered(connection, gatherTimeout);

    const sealed = await seal(key, 'offer', {
      v: 1,
      id,
      sdp: connection.localDescription!.sdp,
    } satisfies SealedOffer);

    let session: { close(): void } | undefined,
      timer: ReturnType<typeof setTimeout> | undefined,
      abort: (() => void) | undefined;

    try {
      // `true` once the host has answered, `false` when this offer's time ran out unanswered.
      const answered = await new Promise<boolean>((resolve, reject) => {
        let applied = false;

        abort = (): void => reject(signal!.reason);
        signal?.addEventListener('abort', abort);

        timer = setTimeout(
          () => resolve(false),
          Math.max(0, Math.min(offerLifetime, deadline - Date.now()))
        );

        session = signaller.offer(
          topic,
          sealed,
          (text) => {
            unseal(key, 'answer', text).then((answer) => {
              if (!isAnswer(answer) || answer.id !== id || applied) {
                return;
              }

              applied = true;

              if (typeof answer.sdp !== 'string') {
                reject(new RoomRefused(answer.refused ?? 'no reason given'));

                return;
              }

              connection
                .setRemoteDescription({ type: 'answer', sdp: answer.sdp })
                .then(() => resolve(true), reject);
            });
          },
          { onWarning }
        );
      });

      session?.close();
      clearTimeout(timer);

      if (answered) {
        onState?.('connecting');

        if (await opened(channel, connectTimeout)) {
          onState?.('connected');

          return new RoomPeer(id, connection, channel, codec);
        }

        throw new ConnectionFailed(
          'The host answered, but no connection could be made between the two networks.'
        );
      }

      if (Date.now() >= deadline) {
        throw new RoomNotFound('Nobody answered for that room.');
      }

      connection.close();
    } catch (error) {
      session?.close();
      clearTimeout(timer);
      connection.close();

      throw error;
    } finally {
      if (abort) {
        signal?.removeEventListener('abort', abort);
      }
    }
  }
};
