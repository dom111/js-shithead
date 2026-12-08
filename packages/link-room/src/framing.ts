import type { Codec, Disposer, MessagePipe } from './pipe.ts';
import { Listeners, jsonCodec } from './pipe.ts';

// Whole messages over a data channel, whatever their size.
//
// A data channel carries messages, but how large a message may safely be depends on the two browsers. RFC 8831 §6.6
// has senders keep to 16 KB for as long as message interleaving isn't supported, and RFC 8841 §6.1 has 64K as the
// limit when none is negotiated, so 16 KiB is the size that needs nothing agreed. Each message is sent as frames of
// at most that, on an ordered, reliable channel, and put back together at the far end. A frame is one byte that says
// whether it ends its message, then the bytes.
//
// `send` on a data channel only queues: a large message would otherwise be buffered whole, and a channel whose buffer
// overflows is closed. Frames wait here until the channel's buffer has drained (`bufferedamountlow`).

/** The part of `RTCDataChannel` this needs, which a test can stand in for. */
export interface DataChannelLike {
  binaryType: string;
  readonly readyState: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(data: ArrayBuffer): void;
  close(): void;
  addEventListener(type: string, listener: (event: any) => void): void;
}

export const maximumFrame = 16 * 1024;

const MORE = 0,
  END = 1,
  // What holding one received frame is counted as, over its bytes.
  FRAME_COST = 64;

export type FramedPipeOptions = {
  codec?: Codec;
  /** The most bytes of one frame, with its first byte. */
  frame?: number;
  /** How much may wait in the channel's own buffer before frames are held back here, in bytes. */
  highWaterMark?: number;
  /** The largest message accepted, in bytes: a peer that sends more, or never ends a message, is cut off. */
  maximumMessage?: number;
};

export class FramedPipe implements MessagePipe {
  #channel: DataChannelLike;
  #codec: Codec;
  #frame: number;
  #highWaterMark: number;
  #queue: ArrayBuffer[] = [];
  #parts: Uint8Array[] = [];
  #partsSize = 0;
  #maximumMessage: number;
  // What the frames of the largest message allowed are counted as, over its bytes, when sent in full frames.
  #allowance: number;
  #messages: Listeners<[unknown]> = new Listeners();
  #closes: Listeners<[]> = new Listeners();
  #closed = false;

  constructor(
    channel: DataChannelLike,
    {
      codec = jsonCodec,
      frame = maximumFrame,
      highWaterMark = 1024 * 1024,
      maximumMessage = 16 * 1024 * 1024,
    }: FramedPipeOptions = {}
  ) {
    if (!(frame >= 2)) {
      throw new RangeError('A frame is at least two bytes.');
    }

    this.#maximumMessage = maximumMessage;
    this.#allowance =
      (Math.ceil(maximumMessage / (frame - 1)) + 1) * (FRAME_COST + 1);
    this.#channel = channel;
    this.#codec = codec;
    this.#frame = frame;
    this.#highWaterMark = highWaterMark;

    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = Math.floor(highWaterMark / 4);

    channel.addEventListener('message', ({ data }: { data: unknown }) =>
      this.#receive(data)
    );
    channel.addEventListener('bufferedamountlow', () => this.#pump());
    channel.addEventListener('open', () => this.#pump());
    channel.addEventListener('close', () => this.#ended());
  }

  get closed(): boolean {
    return this.#closed;
  }

  send(message: unknown): void {
    if (this.#closed) {
      throw new Error('The pipe is closed.');
    }

    const bytes = this.#codec.encode(message),
      size = this.#frame - 1;

    if (bytes.length > this.#maximumMessage) {
      throw new RangeError(
        `A message may be ${this.#maximumMessage} bytes, and this one is ${bytes.length}.`
      );
    }

    for (let offset = 0; offset === 0 || offset < bytes.length; offset += size) {
      const part = bytes.subarray(offset, offset + size),
        frame = new Uint8Array(part.length + 1);

      frame[0] = offset + size >= bytes.length ? END : MORE;
      frame.set(part, 1);

      this.#queue.push(frame.buffer);
    }

    this.#pump();
  }

  onMessage(handler: (message: unknown) => void): Disposer {
    return this.#messages.add(handler);
  }

  onClose(handler: () => void): Disposer {
    return this.#closes.add(handler);
  }

  close(): void {
    this.#channel.close();
    this.#ended();
  }

  #pump(): void {
    while (
      this.#queue.length > 0 &&
      this.#channel.readyState === 'open' &&
      this.#channel.bufferedAmount <= this.#highWaterMark
    ) {
      try {
        this.#channel.send(this.#queue[0]);
      } catch {
        // Half a message can't be taken back, and the rest would be read as nonsense: the pipe is done.
        this.close();

        return;
      }

      this.#queue.shift();
    }
  }

  #receive(data: unknown): void {
    if (this.#closed || !(data instanceof ArrayBuffer) || data.byteLength === 0) {
      return;
    }

    const frame = new Uint8Array(data);

    // A frame that carries nothing and ends nothing is only there to be counted, so it isn't kept.
    if (frame.length === 1 && frame[0] !== END) {
      return;
    }

    this.#parts.push(frame.subarray(1));
    // Each part costs more to hold than its bytes, so a message made of very many very small frames is counted as
    //  what it costs, not what it carries.
    this.#partsSize += frame.length + FRAME_COST;

    if (this.#partsSize > this.#maximumMessage + this.#allowance) {
      this.close();

      return;
    }

    if (frame[0] !== END) {
      return;
    }

    this.#partsSize = 0;

    const parts = this.#parts.splice(0),
      whole = new Uint8Array(
        parts.reduce((total, part) => total + part.length, 0)
      );

    parts.reduce((offset, part) => {
      whole.set(part, offset);

      return offset + part.length;
    }, 0);

    let message: unknown;

    try {
      message = this.#codec.decode(whole);
    } catch {
      // What can't be read is from a peer that speaks something else: there is nothing to do with it.
      return;
    }

    this.#messages.emit(message);
  }

  #ended(): void {
    if (this.#closed) {
      return;
    }

    this.#closed = true;
    this.#queue.length = 0;
    this.#parts.length = 0;
    this.#closes.emit();
  }
}

export default FramedPipe;
