import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRoomSecret,
  deriveRoomKeys,
  readRoomLink,
  roomLink,
  seal,
  unseal,
} from '../src/index.ts';

test('a link carries its secret in the fragment, and is read back', () => {
  const secret = createRoomSecret(),
    link = roomLink('https://example.test/play?x=1#theme=dark', {
      secret,
      via: ['wss://one.test', 'wss://two.test/announce'],
    });

  assert.equal(new URL(link).search, '?x=1');
  assert.ok(!new URL(link).search.includes(secret));
  assert.deepEqual(readRoomLink(link), {
    secret,
    via: ['wss://one.test', 'wss://two.test/announce'],
  });
  assert.ok(new URL(link).hash.includes('theme=dark'));
  assert.equal(readRoomLink('https://example.test/play'), null);
});

test('a secret gives the same topic and key each time, and each application its own', async () => {
  const secret = createRoomSecret(),
    one = await deriveRoomKeys('app-one', secret),
    again = await deriveRoomKeys('app-one', secret),
    other = await deriveRoomKeys('app-two', secret);

  assert.equal(one.topic.length, 20);
  assert.deepEqual(one.topic, again.topic);
  assert.notDeepEqual(one.topic, other.topic);

  const sealed = await seal(one.key, 'offer', { sdp: 'v=0' });

  assert.deepEqual(await unseal(again.key, 'offer', sealed), { sdp: 'v=0' });
  assert.equal(await unseal(other.key, 'offer', sealed), null);
});

test('what is sealed can be neither changed nor turned round', async () => {
  const { key } = await deriveRoomKeys('app', createRoomSecret()),
    sealed = await seal(key, 'offer', 'hello'),
    changed = sealed.slice(0, -2) + (sealed.endsWith('AA') ? 'BB' : 'AA');

  assert.equal(await unseal(key, 'offer', changed), null);
  assert.equal(await unseal(key, 'answer', sealed), null);
  assert.equal(await unseal(key, 'offer', 'not sealed at all!'), null);
});

test('a short secret is refused', async () => {
  await assert.rejects(deriveRoomKeys('app', 'c2hvcnQ'), RangeError);
});
