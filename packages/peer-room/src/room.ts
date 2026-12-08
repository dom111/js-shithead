import type { Codec, MessagePipe } from './pipe.ts';
import { FramedPipe } from './framing.ts';
import {
  createHostIdentity,
  createRoomSecret,
  deriveRoomKeys,
  hostIdOf,
  seal,
  sign,
  unseal,
  verify,
} from './link.ts';
import type { HostIdentity, Signed } from './link.ts';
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
//
// That key is every link-holder's, though, so it can't tell the host from another guest. The host signs each answer
// with a key of its own, which the link names, and a joiner takes no other answer (`link.ts`).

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
  /** The id of the key this host signs with, for the link (`roomLink`). */
  readonly host: string;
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

type SealedOffer = { v: 1; id: string; at: number; sdp: string };
type SealedAnswer = {
  v: 1;
  id: string;
  sdp?: string;
  refused?: string;
} & Partial<Signed>;

// How far an offer's time may be from the host's clock, either way: longer than any offer is tried for, with room
//  for two clocks that disagree. An answer is remembered for as long, so an offer said again inside that time gets
//  the answer it got before, and one said again after it is too old to be taken.
const OFFER_AGE = 10 * 60_000,
  // How many offers' answers are remembered at once. A room that is sent more than this is being flooded.
  ANSWERS = 256;

const isOffer = (value: unknown): value is SealedOffer =>
    typeof value === 'object' &&
    value !== null &&
    (value as SealedOffer).v === 1 &&
    typeof (value as SealedOffer).id === 'string' &&
    (value as SealedOffer).id.length <= 64 &&
    typeof (value as SealedOffer).at === 'number' &&
    typeof (value as SealedOffer).sdp === 'string',
  isAnswer = (value: unknown): value is SealedAnswer =>
    typeof value === 'object' &&
    value !== null &&
    (value as SealedAnswer).v === 1 &&
    typeof (value as SealedAnswer).id === 'string',
  // What the host signs: the offer it answers, and all of what it answers with.
  signedPart = (
    offer: { id: string; sdp: string },
    { sdp, refused }: { sdp?: string; refused?: string }
  ): unknown => [offer.id, offer.sdp, sdp ?? null, refused ?? null];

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

    // And a connection whose only channel has closed has nothing left to do.
    this.onClose(() => connection.close());
  }

  override close(): void {
    super.close();
    this.connection.close();
  }
}

// One channel, agreed by both sides beforehand rather than announced by one of them: ordered and reliable, which is
//  what `createDataChannel` gives unless asked otherwise.
const openChannel = (connection: RTCPeerConnection): RTCDataChannel =>
  connection.createDataChannel('peer-room', { negotiated: true, id: 0 });

// Whether the channel opened: `false` when it closed, the connection failed, `timeout` passed or `signal` aborted.
const opened = (
  connection: RTCPeerConnection,
  channel: RTCDataChannel,
  timeout: number,
  signal?: AbortSignal
): Promise<boolean> =>
  new Promise((resolve) => {
    if (channel.readyState === 'open') {
      resolve(true);

      return;
    }

    const settle = (open: boolean) => (): void => {
        clearTimeout(timer);
        resolve(open);
      },
      timer = setTimeout(settle(false), timeout);

    channel.addEventListener('open', settle(true));
    channel.addEventListener('close', settle(false));
    connection.addEventListener('connectionstatechange', () => {
      if (['failed', 'closed'].includes(connection.connectionState)) {
        settle(false)();
      }
    });
    signal?.addEventListener('abort', settle(false));
  });

/** Opens a room and listens for peers until it is closed. With no `secret`, a new one is made. */
export const hostRoom = async ({
  appId,
  signaller,
  secret = createRoomSecret(),
  identity,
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
  /** The key this host signs its answers with. With none, a new one is made, and old links stop working. */
  identity?: HostIdentity;
  /** How many peers may be in the room at once, counting those still connecting. */
  maxPeers?: number;
  onPeer: (peer: Peer) => void;
}): Promise<HostedRoom> => {
  const { topic, key } = await deriveRoomKeys(appId, secret),
    signing = identity ?? (await createHostIdentity()),
    host = await hostIdOf(signing),
    peers: Set<Peer> = new Set(),
    // Connections that have been answered and haven't opened yet.
    connecting: Set<RTCPeerConnection> = new Set(),
    // The answer to each offer, by the offer's id: a joiner says its offer again until it hears back, and through
    //  every tracker, and each of those must get the one answer.
    answers: Map<
      string,
      { sdp: string; answer: Promise<string>; timer: ReturnType<typeof setTimeout> }
    > = new Map();

  let closed = false;

  const sealed = async (
      offer: SealedOffer,
      part: { sdp?: string; refused?: string }
    ): Promise<string> =>
      seal(key, 'answer', {
        v: 1,
        id: offer.id,
        ...part,
        ...(await sign(signing, signedPart(offer, part))),
      } satisfies SealedAnswer),
    accept = async (offer: SealedOffer): Promise<string> => {
      if (peers.size + connecting.size >= maxPeers) {
        return sealed(offer, { refused: 'full' });
      }

      const connection = new PeerConnection(rtcConfiguration);

      connecting.add(connection);

      try {
        const channel = openChannel(connection);

        await connection.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
        await connection.setLocalDescription(await connection.createAnswer());
        await gathered(connection, gatherTimeout);

        opened(connection, channel, connectTimeout).then((open) => {
          connecting.delete(connection);

          if (!open || closed) {
            connection.close();

            return;
          }

          const peer = new RoomPeer(offer.id, connection, channel, codec);

          peers.add(peer);
          peer.onClose(() => peers.delete(peer));

          onPeer(peer);
        });

        return await sealed(offer, { sdp: connection.localDescription!.sdp });
      } catch (error) {
        connecting.delete(connection);
        connection.close();

        throw error;
      }
    };

  const session = signaller.listen(
    topic,
    async (text) => {
      const offer = await unseal(key, 'offer', text);

      // Not sealed with this room's key (somebody else's, or a tracker's own traffic), or too old to be anything
      //  but a recording played back.
      if (
        closed ||
        !isOffer(offer) ||
        Math.abs(Date.now() - offer.at) > OFFER_AGE
      ) {
        return null;
      }

      const known = answers.get(offer.id);

      if (known) {
        // The same id on a different offer is somebody trying to have another's answer.
        return known.sdp === offer.sdp ? known.answer : null;
      }

      if (answers.size >= ANSWERS) {
        return null;
      }

      const answer = accept(offer);

      answers.set(offer.id, {
        sdp: offer.sdp,
        answer,
        timer: setTimeout(() => answers.delete(offer.id), OFFER_AGE * 2),
      });

      // An offer that couldn't be answered may be tried again.
      answer.catch(() => {
        clearTimeout(answers.get(offer.id)?.timer);
        answers.delete(offer.id);
      });

      return answer;
    },
    { onWarning }
  );

  return {
    secret,
    host,
    peers,
    stopListening: () => session.close(),
    close: () => {
      closed = true;
      session.close();

      answers.forEach(({ timer }) => clearTimeout(timer));
      answers.clear();

      [...connecting].forEach((connection) => connection.close());
      connecting.clear();

      [...peers].forEach((peer) => peer.close());
    },
  };
};

export type JoinState = 'finding' | 'connecting' | 'connected';

/**
 * Joins the room `secret` names, hosted by `host`, and resolves with the host once the connection is open. It rejects
 * with `RoomNotFound` when nobody answers within `timeout`, `ConnectionFailed` when the host answers and the two
 * can't be connected, and `RoomRefused` when the host says no. Only an answer signed by `host` counts as one.
 */
export const joinRoom = async ({
  appId,
  signaller,
  secret,
  host,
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
  /** The id of the host's key, from the link (`readRoomLink`). */
  host: string;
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

    const connection = new PeerConnection(rtcConfiguration);

    let session: { close(): void } | undefined,
      timer: ReturnType<typeof setTimeout> | undefined,
      abort: (() => void) | undefined,
      kept = false;

    try {
      const channel = openChannel(connection),
        id = crypto.randomUUID();

      await connection.setLocalDescription(await connection.createOffer());
      await gathered(connection, gatherTimeout);

      signal?.throwIfAborted();

      const offer = { id, sdp: connection.localDescription!.sdp },
        text = await seal(key, 'offer', {
          v: 1,
          at: Date.now(),
          ...offer,
        } satisfies SealedOffer);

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
          text,
          (reply) => {
            (async (): Promise<void> => {
              const answer = await unseal(key, 'answer', reply);

              // Anyone with the link can seal an answer. Only the host can sign one.
              if (
                !isAnswer(answer) ||
                answer.id !== id ||
                !(await verify(host, answer, signedPart(offer, answer))) ||
                applied
              ) {
                return;
              }

              applied = true;

              if (typeof answer.sdp !== 'string') {
                reject(new RoomRefused(answer.refused ?? 'no reason given'));

                return;
              }

              await connection.setRemoteDescription({
                type: 'answer',
                sdp: answer.sdp,
              });

              resolve(true);
            })().catch(reject);
          },
          { onWarning }
        );
      });

      session?.close();
      clearTimeout(timer);

      if (answered) {
        onState?.('connecting');

        const open = await opened(connection, channel, connectTimeout, signal);

        signal?.throwIfAborted();

        if (!open) {
          throw new ConnectionFailed(
            'The host answered, but no connection could be made between the two networks.'
          );
        }

        onState?.('connected');
        kept = true;

        return new RoomPeer(id, connection, channel, codec);
      }

      if (Date.now() >= deadline) {
        throw new RoomNotFound('Nobody answered for that room.');
      }
    } finally {
      session?.close();
      clearTimeout(timer);

      if (abort) {
        signal?.removeEventListener('abort', abort);
      }

      if (!kept) {
        connection.close();
      }
    }
  }
};
