import type {
  Signaller,
  SignallerEvents,
  SignallingSession,
} from './Signaller.ts';

// Signalling through WebTorrent-style WebSocket trackers.
//
// A tracker keeps, for each 20-byte info-hash, the peers that have announced under it, and passes WebRTC offers and
// answers between them: an announce may carry offers, each of which the tracker hands to one other peer in the swarm,
// and an announce carrying an `answer` and a `to_peer_id` is handed to that peer. Nothing more is asked of it, and
// there are public ones, so a room needs no server of its own. The protocol has no written specification: this
// follows the reference implementation, https://github.com/webtorrent/bittorrent-tracker (`server.js`,
// `lib/server/parse-websocket.js`).
//
// Here the info-hash is the room's topic, the host is a peer that only answers, and a joiner is a peer that only
// offers. A tracker chooses for itself which peers get an announce's offers, so a joiner sends the same sealed offer
// several times over: whoever else is in the swarm gets a copy and, not being the host, ignores it.

type TrackerMessage = {
  action?: string;
  info_hash?: string;
  peer_id?: string;
  offer?: { type?: string; sdp?: string };
  offer_id?: string;
  answer?: { type?: string; sdp?: string };
  interval?: number;
  'failure reason'?: string;
};

type WebSocketConstructor = new (url: string) => WebSocket;

/**
 * Public trackers, as WebTorrent's `create-torrent` and Trystero list them. Nobody promises they stay up, so a room
 * is announced on all of them and found through any.
 */
export const publicTrackers: string[] = [
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.webtorrent.dev',
];

export type TrackerSignallerOptions = {
  /** How many peers of the swarm each announce's offer is sent to. */
  copies?: number;
  /** How long a joiner waits before offering again, in milliseconds. */
  retry?: number;
  /** How long to wait before reconnecting to a tracker that dropped, in milliseconds: doubled each time, up to a minute. */
  reconnect?: number;
  /** A `WebSocket` to use in place of the global one. */
  WebSocket?: WebSocketConstructor;
};

// Bytes as a string of one character each, which is how the tracker protocol puts binary values in JSON.
const binary = (bytes: Uint8Array): string =>
    Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''),
  randomId = (): string => binary(crypto.getRandomValues(new Uint8Array(20)));

export class TrackerSignaller implements Signaller {
  #urls: string[];
  #copies: number;
  #retry: number;
  #reconnect: number;
  #WebSocket: WebSocketConstructor;

  constructor(
    urls: string[],
    {
      copies = 5,
      retry = 5000,
      reconnect = 1000,
      WebSocket: WebSocketClass = globalThis.WebSocket,
    }: TrackerSignallerOptions = {}
  ) {
    if (urls.length === 0) {
      throw new TypeError('A tracker signaller needs at least one tracker.');
    }

    this.#urls = urls;
    this.#copies = copies;
    this.#retry = retry;
    this.#reconnect = reconnect;
    this.#WebSocket = WebSocketClass;
  }

  listen(
    topic: Uint8Array,
    onOffer: (offer: string) => Promise<string | null>,
    events: SignallerEvents = {}
  ): SignallingSession {
    return this.#session(topic, events, (send, self) => ({
      // A tracker forgets a peer that stops announcing, so the host says it is still there as often as it is asked
      //  to, or every minute when it isn't told.
      every: (interval) => Math.min(Math.max(interval ?? 60, 10), 120) * 1000,
      announce: (first) =>
        send({ event: first ? 'started' : 'update', numwant: 0 }),
      message: (message) => {
        const offer = message.offer?.sdp,
          from = message.peer_id,
          offerId = message.offer_id;

        if (
          typeof offer !== 'string' ||
          typeof from !== 'string' ||
          from === self()
        ) {
          return;
        }

        onOffer(offer).then(
          (answer) => {
            if (answer !== null) {
              send({
                to_peer_id: from,
                offer_id: offerId,
                answer: { type: 'answer', sdp: answer },
              });
            }
          },
          (error) => events.onWarning?.(error)
        );
      },
    }));
  }

  offer(
    topic: Uint8Array,
    offer: string,
    onAnswer: (answer: string) => void,
    events: SignallerEvents = {}
  ): SignallingSession {
    return this.#session(topic, events, (send) => ({
      every: () => this.#retry,
      announce: (first) =>
        send({
          event: first ? 'started' : 'update',
          numwant: this.#copies,
          offers: new Array(this.#copies).fill(0).map(() => ({
            offer: { type: 'offer', sdp: offer },
            offer_id: randomId(),
          })),
        }),
      message: (message) => {
        if (typeof message.answer?.sdp === 'string') {
          onAnswer(message.answer.sdp);
        }
      },
    }));
  }

  // One socket to each tracker, kept open and announced on until closed. A room is found through whichever tracker
  //  both sides can reach, so one that is down is a warning and no more.
  #session(
    topic: Uint8Array,
    { onWarning }: SignallerEvents,
    role: (
      send: (fields: object) => void,
      self: () => string
    ) => {
      every: (interval?: number) => number;
      announce: (first: boolean) => void;
      message: (message: TrackerMessage) => void;
    }
  ): SignallingSession {
    const infoHash = binary(topic);

    if (topic.length !== 20) {
      throw new RangeError('A tracker topic is 20 bytes.');
    }

    let closed = false;

    const closers = this.#urls.map((url) => {
      let socket: WebSocket | null = null,
        timer: ReturnType<typeof setTimeout> | undefined,
        delay = this.#reconnect,
        // A name of its own for each socket: a tracker that hears the old one close after the new one has announced
        //  would otherwise take the room off its list.
        peerId = randomId();

      const { every, announce, message } = role((fields) => {
          if (socket?.readyState === 1) {
            socket.send(
              JSON.stringify({
                action: 'announce',
                info_hash: infoHash,
                peer_id: peerId,
                uploaded: 0,
                downloaded: 0,
                left: 1,
                ...fields,
              })
            );
          }
        }, () => peerId),
        again = (interval?: number): void => {
          clearTimeout(timer);

          timer = setTimeout(() => {
            announce(false);
            again(interval);
          }, every(interval));
        },
        retry = (): void => {
          clearTimeout(timer);

          timer = setTimeout(connect, delay);
          delay = Math.min(delay * 2, 60_000);
        },
        connect = (): void => {
          if (closed) {
            return;
          }

          peerId = randomId();

          try {
            socket = new this.#WebSocket(url);
          } catch (error) {
            onWarning?.(error as Error);
            retry();

            return;
          }

          socket.onopen = (): void => {
            delay = this.#reconnect;
            announce(true);
            again();
          };

          socket.onmessage = ({ data }: MessageEvent): void => {
            let parsed: TrackerMessage;

            try {
              parsed = JSON.parse(String(data));
            } catch {
              return;
            }

            if (typeof parsed !== 'object' || parsed === null) {
              return;
            }

            if (parsed['failure reason']) {
              onWarning?.(
                new Error(`${url} refused: ${parsed['failure reason']}`)
              );

              return;
            }

            if (parsed.info_hash !== undefined && parsed.info_hash !== infoHash) {
              return;
            }

            // The reply to an announce says how often the tracker wants to hear from a peer.
            if (
              typeof parsed.interval === 'number' &&
              parsed.offer === undefined &&
              parsed.answer === undefined
            ) {
              again(parsed.interval);
            }

            message(parsed);
          };

          socket.onclose = (): void => {
            clearTimeout(timer);

            if (closed) {
              return;
            }

            onWarning?.(new Error(`Lost the connection to ${url}.`));
            retry();
          };

          // A failure to connect closes the socket too, which is where it is handled.
          socket.onerror = (): void => {};
        };

      connect();

      return (): void => {
        clearTimeout(timer);
        socket?.close();
      };
    });

    return {
      close: (): void => {
        closed = true;
        closers.forEach((close) => close());
      },
    };
  }
}

export default TrackerSignaller;
