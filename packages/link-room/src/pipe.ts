// A pipe carries whole messages, in order, to one other party and back. A room gives one for each peer; a pair of
// them joined in memory stands in for one in tests, and for a party that is on the same page as the host.

export type Disposer = () => void;

export interface MessagePipe {
  readonly closed: boolean;
  send(message: unknown): void;
  onMessage(handler: (message: unknown) => void): Disposer;
  onClose(handler: () => void): Disposer;
  close(): void;
}

/** How a message becomes bytes, and comes back. */
export type Codec = {
  encode(message: unknown): Uint8Array;
  decode(bytes: Uint8Array): unknown;
};

const encoder = new TextEncoder(),
  decoder = new TextDecoder();

/** JSON: what `JSON.stringify` drops or changes (`undefined`, `Infinity`, `Map`, class instances) doesn't survive it. */
export const jsonCodec: Codec = {
  encode: (message) => encoder.encode(JSON.stringify(message ?? null)),
  decode: (bytes) => JSON.parse(decoder.decode(bytes)),
};

export class Listeners<Arguments extends unknown[]> {
  #handlers: Set<(...args: Arguments) => void> = new Set();

  get size(): number {
    return this.#handlers.size;
  }

  add(handler: (...args: Arguments) => void): Disposer {
    this.#handlers.add(handler);

    return () => this.#handlers.delete(handler);
  }

  emit(...args: Arguments): void {
    [...this.#handlers].forEach((handler) => handler(...args));
  }
}

class MemoryPipe implements MessagePipe {
  #messages: Listeners<[unknown]> = new Listeners();
  #closes: Listeners<[]> = new Listeners();
  #codec: Codec;
  #closed = false;
  other!: MemoryPipe;

  constructor(codec: Codec) {
    this.#codec = codec;
  }

  get closed(): boolean {
    return this.#closed;
  }

  send(message: unknown): void {
    if (this.#closed) {
      throw new Error('The pipe is closed.');
    }

    // Through the codec, as a message that crossed a network would have been, and not in the sender's turn.
    const bytes = this.#codec.encode(message);

    queueMicrotask(() => {
      if (!this.other.#closed) {
        this.other.#messages.emit(this.#codec.decode(bytes));
      }
    });
  }

  onMessage(handler: (message: unknown) => void): Disposer {
    return this.#messages.add(handler);
  }

  onClose(handler: () => void): Disposer {
    return this.#closes.add(handler);
  }

  close(): void {
    if (this.#closed) {
      return;
    }

    this.#closed = true;
    this.#closes.emit();

    queueMicrotask(() => this.other.close());
  }
}

/** Two pipes, each the other's far end. */
export const createPipePair = (
  codec: Codec = jsonCodec
): [MessagePipe, MessagePipe] => {
  const one = new MemoryPipe(codec),
    two = new MemoryPipe(codec);

  one.other = two;
  two.other = one;

  return [one, two];
};
