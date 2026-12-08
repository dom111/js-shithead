import type {
  Signaller,
  SignallerEvents,
  SignallingSession,
} from './Signaller.ts';

type Message =
  | { kind: 'offer'; from: string; offer: string }
  | { kind: 'answer'; to: string; answer: string };

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/**
 * Signalling between pages of one origin in one browser, over a `BroadcastChannel`: no server at all. It is for
 * trying things out and for tests, as it reaches nobody on another machine.
 */
export class BroadcastChannelSignaller implements Signaller {
  #retry: number;

  constructor({ retry = 1000 }: { retry?: number } = {}) {
    this.#retry = retry;
  }

  listen(
    topic: Uint8Array,
    onOffer: (offer: string) => Promise<string | null>,
    { onWarning }: SignallerEvents = {}
  ): SignallingSession {
    const channel = new BroadcastChannel(`link-room:${hex(topic)}`);

    let closed = false;

    channel.onmessage = ({ data }: MessageEvent<Message>): void => {
      if (data?.kind !== 'offer') {
        return;
      }

      onOffer(data.offer).then(
        (answer) => {
          if (answer !== null && !closed) {
            channel.postMessage({
              kind: 'answer',
              to: data.from,
              answer,
            } satisfies Message);
          }
        },
        (error) => onWarning?.(error)
      );
    };

    return {
      close: () => {
        closed = true;
        channel.close();
      },
    };
  }

  offer(
    topic: Uint8Array,
    offer: string,
    onAnswer: (answer: string) => void
  ): SignallingSession {
    const channel = new BroadcastChannel(`link-room:${hex(topic)}`),
      from = crypto.randomUUID(),
      post = (): void =>
        channel.postMessage({ kind: 'offer', from, offer } satisfies Message),
      // Nobody may be listening yet, and a broadcast isn't kept for them, so the offer is said again until closed.
      timer = setInterval(post, this.#retry);

    channel.onmessage = ({ data }: MessageEvent<Message>): void => {
      if (data?.kind === 'answer' && data.to === from) {
        onAnswer(data.answer);
      }
    };

    post();

    return {
      close: () => {
        clearInterval(timer);
        channel.close();
      },
    };
  }
}

export default BroadcastChannelSignaller;
