import type { Disposer, MessagePipe } from './pipe.ts';
import { Listeners } from './pipe.ts';

// Named channels, and requests with replies, over a pipe.
//
// The shape is the one `@civ-clone/core-data-client`'s `Transport` has (`send`, `receive`, `receiveOnce`, `request`,
// `reply`), so that what is written against one can be moved to the other. A message is `{ channel, data }`; a request
// adds an `id`, and its reply carries that back as `re`, so both sides may ask on the same channel at once.

/** For one channel: what this side sends on it, and what it receives. */
export type ChannelData<Send = unknown, Receive = unknown> = {
  send: Send;
  receive: Receive;
};

export type Protocol = { [channel: string]: ChannelData };

/** A protocol as the other side has it. */
export type Flip<P extends Protocol> = {
  [Channel in keyof P]: ChannelData<P[Channel]['receive'], P[Channel]['send']>;
};

export type MessageMeta = {
  /** The request this message makes, to be answered with `reply` or `fail`. */
  id?: number;
};

type Envelope = {
  channel: string;
  data?: unknown;
  id?: number;
  re?: number;
  error?: string;
};

/** A request the other side answered with a failure, or that could not be answered at all. */
export class RequestFailed extends Error {
  override name = 'RequestFailed';
  readonly channel: string;

  constructor(channel: string, message: string) {
    super(message);

    this.channel = channel;
  }
}

const isEnvelope = (message: unknown): message is Envelope =>
  typeof message === 'object' &&
  message !== null &&
  typeof (message as Envelope).channel === 'string';

type Waiting = {
  channel: string;
  resolve: (data: any) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

export class Transport<P extends Protocol = Protocol> {
  #pipe: MessagePipe;
  #handlers: Map<string, Listeners<[any, MessageMeta]>> = new Map();
  #waiting: Map<number, Waiting> = new Map();
  #nextId = 1;
  #disposers: Disposer[];

  constructor(pipe: MessagePipe) {
    this.#pipe = pipe;

    this.#disposers = [
      pipe.onMessage((message) => this.#receive(message)),
      pipe.onClose(() => this.#failAll('The connection has closed.')),
    ];
  }

  get pipe(): MessagePipe {
    return this.#pipe;
  }

  send<Channel extends keyof P & string>(
    channel: Channel,
    data: P[Channel]['send']
  ): void {
    this.#pipe.send({ channel, data } satisfies Envelope);
  }

  receive<Channel extends keyof P & string>(
    channel: Channel,
    handler: (data: P[Channel]['receive'], meta: MessageMeta) => void
  ): Disposer {
    if (!this.#handlers.has(channel)) {
      this.#handlers.set(channel, new Listeners());
    }

    return this.#handlers.get(channel)!.add(handler);
  }

  receiveOnce<Channel extends keyof P & string>(
    channel: Channel,
    handler: (data: P[Channel]['receive'], meta: MessageMeta) => void
  ): Disposer {
    const dispose = this.receive(channel, (data, meta) => {
      dispose();
      handler(data, meta);
    });

    return dispose;
  }

  /** Asks, and resolves with the reply. It rejects with `RequestFailed` when the other side fails it, or goes. */
  request<Channel extends keyof P & string>(
    channel: Channel,
    data: P[Channel]['send'],
    { timeout }: { timeout?: number } = {}
  ): Promise<P[Channel]['receive']> {
    return new Promise((resolve, reject) => {
      if (this.#pipe.closed) {
        reject(new RequestFailed(channel, 'The connection has closed.'));

        return;
      }

      const id = this.#nextId++,
        waiting: Waiting = { channel, resolve, reject };

      if (timeout !== undefined) {
        waiting.timer = setTimeout(() => {
          this.#waiting.delete(id);
          reject(new RequestFailed(channel, 'The request was not answered in time.'));
        }, timeout);
      }

      this.#waiting.set(id, waiting);

      try {
        this.#pipe.send({ channel, data, id } satisfies Envelope);
      } catch (error) {
        this.#settle(id);
        reject(error);
      }
    });
  }

  reply<Channel extends keyof P & string>(
    channel: Channel,
    data: P[Channel]['send'],
    id: number
  ): void {
    this.#pipe.send({ channel, data, re: id } satisfies Envelope);
  }

  /** Answers the request `id` with a failure, which rejects it on the asking side. */
  fail(channel: keyof P & string, message: string, id: number): void {
    this.#pipe.send({ channel, re: id, error: message } satisfies Envelope);
  }

  /**
   * Answers each request on `channel` with what `handler` returns, and fails it with the message of what it throws.
   * A message on the channel that isn't a request is handled too, and nothing is sent back.
   */
  answer<Channel extends keyof P & string>(
    channel: Channel,
    handler: (
      data: P[Channel]['receive']
    ) => P[Channel]['send'] | Promise<P[Channel]['send']>
  ): Disposer {
    return this.receive(channel, (data, { id }) => {
      Promise.resolve()
        .then(() => handler(data))
        .then(
          (result) => {
            if (id !== undefined && !this.#pipe.closed) {
              this.reply(channel, result, id);
            }
          },
          (error: unknown) => {
            if (id !== undefined && !this.#pipe.closed) {
              this.fail(
                channel,
                error instanceof Error ? error.message : String(error),
                id
              );
            }
          }
        );
    });
  }

  /** Stops listening to the pipe and rejects what is waiting. The pipe is left open. */
  dispose(): void {
    this.#disposers.splice(0).forEach((dispose) => dispose());
    this.#handlers.clear();
    this.#failAll('The transport is no longer in use.');
  }

  #settle(id: number): Waiting | undefined {
    const waiting = this.#waiting.get(id);

    this.#waiting.delete(id);
    clearTimeout(waiting?.timer);

    return waiting;
  }

  #failAll(message: string): void {
    [...this.#waiting.keys()].forEach((id) => {
      const waiting = this.#settle(id)!;

      waiting.reject(new RequestFailed(waiting.channel, message));
    });
  }

  #receive(message: unknown): void {
    if (!isEnvelope(message)) {
      return;
    }

    if (message.re !== undefined) {
      const waiting = this.#waiting.get(message.re);

      // A reply to nothing that waits, or on another channel than was asked on, is dropped.
      if (!waiting || waiting.channel !== message.channel) {
        return;
      }

      this.#settle(message.re);

      if (message.error !== undefined) {
        waiting.reject(new RequestFailed(message.channel, message.error));

        return;
      }

      waiting.resolve(message.data);

      return;
    }

    const handlers = this.#handlers.get(message.channel);

    if (!handlers?.size && message.id !== undefined) {
      this.fail(message.channel, `Nothing answers "${message.channel}".`, message.id);

      return;
    }

    handlers?.emit(message.data, { id: message.id });
  }
}

export default Transport;
