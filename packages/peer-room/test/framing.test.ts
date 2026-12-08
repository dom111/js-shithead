import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FramedPipe, maximumFrame } from '../src/index.ts';
import type { DataChannelLike } from '../src/index.ts';

// A data channel that hands what is sent to its other end, counts what it was given, and can be made to fill up.
class FakeChannel implements DataChannelLike {
  binaryType = 'blob';
  readyState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  other!: FakeChannel;
  sent: number[] = [];
  holding = false;
  #listeners: Map<string, ((event: any) => void)[]> = new Map();

  send(data: ArrayBuffer): void {
    this.sent.push(data.byteLength);

    if (this.holding) {
      this.bufferedAmount += data.byteLength;
    }

    this.other.emit('message', { data });
  }

  drain(): void {
    this.bufferedAmount = 0;
    this.emit('bufferedamountlow', {});
  }

  close(): void {
    this.readyState = 'closed';
    this.emit('close', {});
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }

  emit(type: string, event: any): void {
    (this.#listeners.get(type) ?? []).forEach((listener) => listener(event));
  }
}

const pair = (): [FakeChannel, FakeChannel] => {
  const one = new FakeChannel(),
    two = new FakeChannel();

  one.other = two;
  two.other = one;

  return [one, two];
};

test('a message larger than a frame arrives whole, in frames no larger than allowed', () => {
  const [near, far] = pair(),
    sender = new FramedPipe(near),
    receiver = new FramedPipe(far),
    received: unknown[] = [],
    large = { text: 'é'.repeat(40_000), list: [1, 2, 3] };

  receiver.onMessage((message) => received.push(message));

  sender.send(large);
  sender.send('small');
  sender.send('');

  assert.deepEqual(received, [large, 'small', '']);
  assert.ok(near.sent.length > 5);
  assert.ok(near.sent.every((size) => size <= maximumFrame));
});

test('frames wait while the channel is full, and go when it drains', () => {
  const [near, far] = pair(),
    sender = new FramedPipe(near, { highWaterMark: 40_000 }),
    receiver = new FramedPipe(far),
    received: unknown[] = [];

  receiver.onMessage((message) => received.push(message));
  near.holding = true;

  sender.send('x'.repeat(200_000));

  assert.equal(received.length, 0);
  assert.ok(near.sent.length < 5);
  assert.equal(near.bufferedAmountLowThreshold, 10_000);

  while (received.length === 0) {
    near.drain();
  }

  assert.equal((received[0] as string).length, 200_000);
});

test('closing either end closes the pipe, once', () => {
  const [near, far] = pair(),
    sender = new FramedPipe(near),
    receiver = new FramedPipe(far);

  let closes = 0;

  receiver.onClose(() => closes++);
  far.close();
  receiver.close();

  assert.equal(closes, 1);
  assert.ok(receiver.closed);
  assert.throws(() => receiver.send('late'));
  assert.ok(!sender.closed);
});
