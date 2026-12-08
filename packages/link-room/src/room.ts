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
  /**
   * What was tried, one line to each pair of addresses: for saying why, to somebody who can read it. It holds both
   * ends' addresses, which each end was sent anyway.
   */
  readonly tried: string[];
  /**
   * Whether both ends gave the same public address, so are probably on one network: some networks won't connect two
   * of their own devices this way, and that wants saying differently.
   */
  readonly sameNetwork: boolean;

  constructor(message: string, tried: string[] = []) {
    super(message);

    this.tried = tried;
    this.sameNetwork = sharesAddress(tried);
  }
}

// Whether the two ends' lines of candidates name one server-reflexive address between them.
const sharesAddress = (tried: string[]): boolean => {
  const reflexive = (name: string): string[] =>
      (tried.find((line) => line.startsWith(`${name}: `)) ?? '')
        .slice(name.length + 2)
        .split('; ')
        .filter((candidate) => candidate.endsWith('typ srflx'))
        .map((candidate) => candidate.split(' ')[0]),
    theirs = new Set(reflexive('theirs'));

  return reflexive('mine').some((address) => theirs.has(address));
};

// Each pair of addresses a connection tried, and how far it got, while the connection is still there to ask.
const tried = async (connection: RTCPeerConnection): Promise<string[]> => {
  try {
    const stats = [...(await connection.getStats()).values()] as any[],
      byId = new Map(stats.map((stat) => [stat.id, stat])),
      end = (candidate: any): string =>
        candidate
          ? `${candidate.candidateType} ${candidate.address ?? 'hidden'}:${candidate.port} ${candidate.protocol}`
          : 'unknown',
      sdp = (description: RTCSessionDescription | null, name: string): string =>
        `${name}: ${
          (description?.sdp.match(/^a=candidate:.*$/gm) ?? [])
            .map((line) => line.split(' ').slice(4, 8).join(' '))
            .join('; ') || 'no candidates'
        }`,
      pairs = stats
        .filter(({ type }) => type === 'candidate-pair')
        .map(
          (pair) =>
            `${end(byId.get(pair.localCandidateId))} to ${end(byId.get(pair.remoteCandidateId))}: ${
              pair.state
            }, ${pair.requestsSent ?? '?'} sent, ${pair.responsesReceived ?? '?'} answered, ${
              pair.requestsReceived ?? '?'
            } received`
        );

    return [
      sdp(connection.localDescription, 'mine'),
      sdp(connection.remoteDescription, 'theirs'),
      ...(pairs.length ? pairs : ['no pair of addresses could be tried']),
    ];
  } catch {
    return [];
  }
};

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
type SealedAnswer = {
  v: 1;
  id: string;
  sdp?: string;
  refused?: string;
} & Partial<Signed>;

// How long the answer to an offer is remembered: a joiner says its offer again until it is answered, for no longer
//  than an offer is tried for.
const REMEMBERED = 2 * 60_000,
  // How many offers' answers are remembered at once. Past this the oldest is forgotten, so a flood of offers costs the
  //  room a bounded amount and can't shut anyone out.
  ANSWERS = 256;

const isOffer = (value: unknown): value is SealedOffer =>
    typeof value === 'object' &&
    value !== null &&
    (value as SealedOffer).v === 1 &&
    typeof (value as SealedOffer).id === 'string' &&
    (value as SealedOffer).id.length <= 64 &&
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
  connection.createDataChannel('link-room', { negotiated: true, id: 0 });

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

    if (
      signal?.aborted ||
      channel.readyState === 'closed' ||
      connection.connectionState === 'closed'
    ) {
      resolve(false);

      return;
    }

    const yes = (): void => settle(true),
      no = (): void => settle(false),
      state = (): void => {
        if (['failed', 'closed'].includes(connection.connectionState)) {
          settle(false);
        }
      },
      settle = (open: boolean): void => {
        clearTimeout(timer);
        channel.removeEventListener('open', yes);
        channel.removeEventListener('close', no);
        connection.removeEventListener('connectionstatechange', state);
        signal?.removeEventListener('abort', no);
        resolve(open);
      },
      timer = setTimeout(no, timeout);

    channel.addEventListener('open', yes);
    channel.addEventListener('close', no);
    connection.addEventListener('connectionstatechange', state);
    signal?.addEventListener('abort', no);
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
  holdTimeout = 10_000,
  onWarning,
  RTCPeerConnection: PeerConnection = globalThis.RTCPeerConnection,
}: RoomOptions & {
  secret?: string;
  /**
   * How long a connection still being made keeps its place in a full room, in milliseconds. After it, the place goes
   * to the next to ask.
   */
  holdTimeout?: number;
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
    //  Each with when it was begun, oldest first.
    connecting: Map<RTCPeerConnection, number> = new Map(),
    // The answer to each offer, by the offer itself: a joiner says its offer again until it hears back, and through
    //  every tracker, and each of those must get the one answer.
    answers: Map<
      string,
      { answer: Promise<string>; timer: ReturnType<typeof setTimeout> }
    > = new Map(),
    forget = (offer: string): void => {
      clearTimeout(answers.get(offer)?.timer);
      answers.delete(offer);
    };

  let closed = false,
    flooded = false;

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
      if (peers.size >= maxPeers) {
        return sealed(offer, { refused: 'full' });
      }

      // A place taken only by a connection still being made is kept for a while, so that a joiner part-way in can't be
      //  pushed out by whoever asks next, and then goes to the newcomer: one that was going to open has nearly always
      //  done so by then, and one that never will mustn't keep the place for as long as it is allowed to try.
      if (peers.size + connecting.size >= maxPeers) {
        const [[oldest, begun]] = connecting;

        if (Date.now() - begun < holdTimeout) {
          return sealed(offer, { refused: 'full' });
        }

        connecting.delete(oldest);
        oldest.close();
      }

      const connection = new PeerConnection(rtcConfiguration),
        stillOpen = (): void => {
          if (closed || !connecting.has(connection)) {
            throw new Error('The connection was given up before it was made.');
          }
        };

      connecting.set(connection, Date.now());

      try {
        const channel = openChannel(connection);

        await connection.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
        stillOpen();
        await connection.setLocalDescription(await connection.createAnswer());
        stillOpen();
        await gathered(connection, gatherTimeout);
        stillOpen();

        opened(connection, channel, connectTimeout).then((open) => {
          const waiting = connecting.delete(connection);

          if (!open || closed || !waiting || peers.size >= maxPeers) {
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

      // Not sealed with this room's key: somebody else's, or a tracker's own traffic.
      if (closed || !isOffer(offer)) {
        return null;
      }

      // The id and the description together, so nobody can have another's answer, or keep it from them, by borrowing
      //  their id.
      const name = `${offer.id}\n${offer.sdp}`,
        known = answers.get(name);

      if (known) {
        return known.answer;
      }

      if (answers.size >= ANSWERS) {
        forget(answers.keys().next().value!);

        if (!flooded) {
          flooded = true;

          onWarning?.(
            new Error('The room is being sent more offers than it can remember.')
          );
        }
      }

      const answer = accept(offer);

      answers.set(name, {
        answer,
        timer: setTimeout(() => answers.delete(name), REMEMBERED),
      });

      // An offer that couldn't be answered may be tried again.
      answer.catch(() => {
        if (answers.get(name)?.answer === answer) {
          forget(name);
        }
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

      [...connecting.keys()].forEach((connection) => connection.close());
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
          ...offer,
        } satisfies SealedOffer);

      signal?.throwIfAborted();

      // `true` once the host has answered, `false` when this offer's time ran out unanswered.
      const answered = await new Promise<boolean>((resolve, reject) => {
        let applied = false;

        abort = (): void => reject(signal!.reason);
        signal?.addEventListener('abort', abort);

        if (signal?.aborted) {
          abort();

          return;
        }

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

        // Asked the moment it fails, as a connection that has failed soon forgets what it tried.
        let attempts: Promise<string[]> | null = null;

        const failing = (): void => {
          if (connection.connectionState === 'failed' || connection.iceConnectionState === 'failed') {
            attempts ??= tried(connection);
          }
        };

        connection.addEventListener('connectionstatechange', failing);
        connection.addEventListener('iceconnectionstatechange', failing);

        // And every so often before that, to have the last word from before it failed.
        let latest: string[] = [];

        const watching = setInterval(() => {
          if (!attempts) {
            tried(connection).then((lines) => {
              if (lines.some((line) => line.includes(' to '))) {
                latest = lines;
              }
            });
          }
        }, 1000);

        const open = await opened(connection, channel, connectTimeout, signal);

        clearInterval(watching);
        connection.removeEventListener('connectionstatechange', failing);
        connection.removeEventListener('iceconnectionstatechange', failing);
        signal?.throwIfAborted();

        if (!open) {
          const last = await (attempts ?? tried(connection));

          throw new ConnectionFailed(
            'The host answered, but no connection could be made between the two networks.',
            last.some((line) => line.includes(' to ')) || !latest.length ? last : latest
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
