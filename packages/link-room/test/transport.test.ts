import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPipePair } from '../src/index.ts';
import { RequestFailed, Transport } from '../src/transport.ts';
import type { ChannelData, Flip } from '../src/transport.ts';

type Host = {
  greet: ChannelData<string, never>;
  double: ChannelData<number, number>;
  slow: ChannelData<string, string>;
  nobody: ChannelData<never, null>;
};

const make = (): [Transport<Host>, Transport<Flip<Host>>] => {
  const [one, two] = createPipePair();

  return [new Transport<Host>(one), new Transport<Flip<Host>>(two)];
};

test('a message reaches the handlers of its channel', async () => {
  const [host, guest] = make(),
    heard: string[] = [];

  guest.receive('greet', (text) => heard.push(text));
  guest.receiveOnce('greet', (text) => heard.push(`once ${text}`));

  host.send('greet', 'one');
  host.send('greet', 'two');

  await new Promise((resolve) => setTimeout(resolve));

  assert.deepEqual(heard, ['one', 'once one', 'two']);
});

test('requests on one channel each get their own reply, whatever order they are answered in', async () => {
  const [host, guest] = make(),
    asked: [string, number][] = [];

  host.receive('slow', (text, { id }) => asked.push([text, id!]));

  const first = guest.request('slow', 'first'),
    second = guest.request('slow', 'second');

  await new Promise((resolve) => setTimeout(resolve));

  asked.reverse().forEach(([text, id]) => host.reply('slow', `re ${text}`, id));

  assert.deepEqual(await Promise.all([first, second]), ['re first', 're second']);
});

test('both sides may ask on the same channel at once', async () => {
  const [host, guest] = make();

  host.answer('double', (value) => value * 2);
  guest.answer('double', (value) => value * 2);

  assert.deepEqual(
    await Promise.all([host.request('double', 2), guest.request('double', 5)]),
    [4, 10]
  );
});

test('a request fails when its handler throws, when nothing answers it, and when the pipe closes', async () => {
  const [host, guest] = make();

  host.answer('slow', (text) => {
    if (text === 'bad') {
      throw new Error('No.');
    }

    return new Promise(() => {});
  });

  await assert.rejects(guest.request('slow', 'bad'), (error: RequestFailed) => {
    assert.equal(error.name, 'RequestFailed');
    assert.equal(error.channel, 'slow');
    assert.equal(error.message, 'No.');

    return true;
  });

  await assert.rejects(guest.request('nobody', null), /Nothing answers/);
  await assert.rejects(guest.request('slow', 'late', { timeout: 10 }), /in time/);

  const waiting = guest.request('slow', 'never');

  host.pipe.close();

  await assert.rejects(waiting, /closed/);
  await assert.rejects(guest.request('slow', 'after'), /closed/);
});
