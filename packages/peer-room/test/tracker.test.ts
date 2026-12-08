import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore: the reference tracker has no types.
import { Server } from 'bittorrent-tracker';
import { TrackerSignaller, deriveRoomKeys, createRoomSecret } from '../src/index.ts';

// The reference tracker (webtorrent/bittorrent-tracker), run here, so the signaller is tried against the real thing.
let server: any, url: string;

before(async () => {
  server = new Server({ udp: false, http: false, ws: true, stats: false });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  url = `ws://127.0.0.1:${server.ws.address().port}`;
});

after(() => new Promise<void>((resolve) => server.close(resolve)));

const topicFor = async (): Promise<Uint8Array> =>
  (await deriveRoomKeys('test', createRoomSecret())).topic;

test('an offer reaches the host and its answer comes back, through a tracker', async () => {
  const topic = await topicFor(),
    signaller = new TrackerSignaller([url], { retry: 100 }),
    offers: string[] = [],
    host = signaller.listen(topic, async (offer) => {
      offers.push(offer);

      return `answer to ${offer}`;
    }),
    answer = await new Promise<string>((resolve) => {
      const session = signaller.offer(topic, 'offer-1', (text) => {
        session.close();
        resolve(text);
      });
    });

  host.close();

  assert.equal(answer, 'answer to offer-1');
  assert.ok(offers.every((offer) => offer === 'offer-1'));
});

test('a joiner that arrives before the host is answered once the host is there', async () => {
  const topic = await topicFor(),
    signaller = new TrackerSignaller([url], { retry: 50 }),
    answered = new Promise<string>((resolve) => {
      const session = signaller.offer(topic, 'early', (text) => {
        session.close();
        resolve(text);
      });
    });

  await new Promise((resolve) => setTimeout(resolve, 200));

  const host = signaller.listen(topic, async () => 'late host');

  assert.equal(await answered, 'late host');

  host.close();
});

test('with other joiners in the swarm, each still reaches the host, and only the host answers', async () => {
  const topic = await topicFor(),
    signaller = new TrackerSignaller([url], { retry: 50 }),
    host = signaller.listen(topic, async (offer) => `host:${offer}`),
    sessions: { close(): void }[] = [],
    join = (name: string): Promise<string> =>
      new Promise((resolve) => {
        // Kept open after the answer, as a joiner still connecting would be, so each is in the swarm for the rest.
        sessions.push(signaller.offer(topic, name, resolve));
      }),
    answers = await Promise.all(['a', 'b', 'c', 'd'].map(join));

  assert.deepEqual(answers, ['host:a', 'host:b', 'host:c', 'host:d']);

  sessions.forEach((session) => session.close());
  host.close();
});

test('a tracker that is down is a warning, and another is used', async () => {
  const topic = await topicFor(),
    warnings: string[] = [],
    signaller = new TrackerSignaller(['ws://127.0.0.1:9', url], { retry: 50 }),
    host = signaller.listen(topic, async () => 'still here', {
      onWarning: (error) => warnings.push(error.message),
    }),
    answer = await new Promise<string>((resolve) => {
      const session = signaller.offer(topic, 'offer', (text) => {
        session.close();
        resolve(text);
      });
    });

  host.close();

  assert.equal(answer, 'still here');
  assert.ok(warnings.some((warning) => warning.includes('127.0.0.1:9')));
});

test('one room hears nothing of another on the same tracker', async () => {
  const signaller = new TrackerSignaller([url], { retry: 50 }),
    heard: string[] = [],
    host = signaller.listen(await topicFor(), async (offer) => {
      heard.push(offer);

      return 'wrong room';
    }),
    session = signaller.offer(await topicFor(), 'elsewhere', (text) =>
      heard.push(text)
    );

  await new Promise((resolve) => setTimeout(resolve, 300));

  session.close();
  host.close();

  assert.deepEqual(heard, []);
});
