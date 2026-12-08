import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHostIdentity,
  hostIdOf,
  sign,
  verify,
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
      host: 'aGVsbG8gd29ybGQgaGVsbG8',
      via: ['wss://one.test', 'wss://two.test/announce'],
    });

  assert.equal(new URL(link).search, '?x=1');
  assert.ok(!new URL(link).search.includes(secret));
  assert.deepEqual(readRoomLink(link), {
    secret,
    host: 'aGVsbG8gd29ybGQgaGVsbG8',
    via: ['wss://one.test', 'wss://two.test/announce'],
  });
  assert.ok(new URL(link).hash.includes('theme=dark'));
  assert.equal(readRoomLink('https://example.test/play'), null);
  // A secret with no host named is no room link: there would be nobody to believe.
  assert.equal(readRoomLink(`https://example.test/play#room=${secret}`), null);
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
  await assert.rejects(deriveRoomKeys('app', 'abcde'), TypeError);
});

test('only the host a link names signs what a joiner will believe', async () => {
  const host = await createHostIdentity(),
    other = await createHostIdentity(),
    id = await hostIdOf(host),
    signed = await sign(host, ['offer', 'answer']);

  assert.equal(id.length, 22);
  assert.ok(await verify(id, signed, ['offer', 'answer']));
  // Something else signed, another key's signature, and another key passed off under the host's name.
  assert.ok(!(await verify(id, signed, ['offer', 'another answer'])));
  assert.ok(!(await verify(id, await sign(other, ['offer', 'answer']), ['offer', 'answer'])));
  assert.ok(!(await verify(id, { ...signed, key: (await sign(other, 1)).key }, ['offer', 'answer'])));
  assert.ok(!(await verify(id, undefined, ['offer', 'answer'])));
  assert.ok(!(await verify(id, { key: '!', signature: '!' }, ['offer', 'answer'])));
});
