import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BroadcastChannelSignaller,
  ConnectionFailed,
  RoomNotFound,
  RoomRefused,
  createHostIdentity,
  createRoomSecret,
  deriveRoomKeys,
  hostRoom,
  joinRoom,
  seal,
  sign,
  unseal,
} from '../src/index.ts';
import type { Peer } from '../src/index.ts';

// Rooms without a browser: a stand-in for `RTCPeerConnection` whose "description" is a name, and which connects to
// the stand-in whose name it was given as its remote description. What is tried here is who a joiner will believe,
// and what is left behind when things stop half way, neither of which needs a real connection.

const connections: Map<string, FakeConnection> = new Map();

let made = 0;

class FakeChannel extends EventTarget {
  binaryType = 'blob';
  readyState = 'connecting';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  other: FakeChannel | null = null;

  send(data: ArrayBuffer): void {
    const other = this.other!;

    queueMicrotask(() =>
      other.dispatchEvent(Object.assign(new Event('message'), { data }))
    );
  }

  close(): void {
    if (this.readyState === 'closed') {
      return;
    }

    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
    this.other?.close();
  }

  open(other: FakeChannel): void {
    this.other = other;
    this.readyState = 'open';
    this.dispatchEvent(new Event('open'));
  }
}

class FakeConnection extends EventTarget {
  static connects = true;

  name = `connection-${++made}`;
  iceGatheringState = 'complete';
  connectionState = 'new';
  localDescription: { sdp: string } | null = null;
  remote: string | null = null;
  channel = new FakeChannel();

  constructor() {
    super();

    connections.set(this.name, this);
  }

  createDataChannel(): FakeChannel {
    return this.channel;
  }

  async createOffer(): Promise<{ type: string; sdp: string }> {
    return { type: 'offer', sdp: this.name };
  }

  async createAnswer(): Promise<{ type: string; sdp: string }> {
    return { type: 'answer', sdp: this.name };
  }

  async setLocalDescription({ sdp }: { sdp: string }): Promise<void> {
    this.localDescription = { sdp };
  }

  async setRemoteDescription({ type, sdp }: { type: string; sdp: string }): Promise<void> {
    this.remote = sdp;

    const other = connections.get(sdp);

    // The side that takes the answer is the last to know, so that is when the two are joined.
    if (type === 'answer' && FakeConnection.connects && other?.remote === this.name) {
      this.connectionState = other.connectionState = 'connected';
      this.channel.open(other.channel);
      other.channel.open(this.channel);
    }
  }

  close(): void {
    if (this.connectionState === 'closed') {
      return;
    }

    this.connectionState = 'closed';
    this.channel.close();
  }
}

const RTCPeerConnection = FakeConnection as unknown as typeof globalThis.RTCPeerConnection,
  options = (appId = 'test') => ({
    appId,
    signaller: new BroadcastChannelSignaller({ retry: 20 }),
    RTCPeerConnection,
  }),
  tick = (time = 30): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, time)),
  open = (): number =>
    [...connections.values()].filter(
      ({ connectionState }) => connectionState !== 'closed'
    ).length;

test('a joiner and a host are connected, and what one sends the other receives', async () => {
  const peers: Peer[] = [],
    room = await hostRoom({ ...options(), onPeer: (peer) => peers.push(peer) }),
    host = await joinRoom({ ...options(), secret: room.secret, host: room.host }),
    heard: unknown[] = [];

  await tick();

  assert.equal(peers.length, 1);
  assert.equal(room.peers.size, 1);

  peers[0].onMessage((message) => heard.push(message));
  host.send({ hello: 'host' });
  await tick();

  assert.deepEqual(heard, [{ hello: 'host' }]);

  // A peer that goes is no longer in the room, and its connection is closed at both ends.
  host.close();
  await tick();

  assert.equal(room.peers.size, 0);
  assert.equal(open(), 0);

  room.close();
});

test('another holder of the link who answers first is not believed, whatever it answers with', async () => {
  const peers: Peer[] = [],
    room = await hostRoom({ ...options(), onPeer: (peer) => peers.push(peer) }),
    { topic, key } = await deriveRoomKeys('test', room.secret),
    impostor = await createHostIdentity(),
    evil = new FakeConnection(),
    seen: string[] = [];

  // A guest who kept the link: it has the room's key, so it can read every offer and seal an answer, and it answers
  //  at once, ahead of the host, three ways: as itself, refusing, and signed with a key of its own.
  const listening = new BroadcastChannelSignaller().listen(topic, async (text) => {
    const offer = (await unseal(key, 'offer', text)) as { id: string; sdp: string };

    seen.push(offer.id);

    return seal(
      key,
      'answer',
      [
        { v: 1, id: offer.id, sdp: evil.name },
        { v: 1, id: offer.id, refused: 'full' },
        {
          v: 1,
          id: offer.id,
          sdp: evil.name,
          ...(await sign(impostor, [offer.id, offer.sdp, evil.name, null])),
        },
      ][seen.length % 3]
    );
  });

  for (let join = 0; join < 3; join++) {
    const host = await joinRoom({ ...options(), secret: room.secret, host: room.host });

    assert.equal((host.connection as unknown as FakeConnection).remote !== evil.name, true);

    host.close();
  }

  // All three kinds of answer were given, and each join still ended at the host.
  assert.ok(seen.length >= 3);
  assert.equal(peers.length, 3);

  listening.close();
  evil.close();
  room.close();
});

test('nobody hosting, a full room and two networks that will not connect each say which', async () => {
  await assert.rejects(
    joinRoom({
      ...options(),
      secret: createRoomSecret(),
      host: 'nobody',
      timeout: 150,
      offerLifetime: 60,
    }),
    RoomNotFound
  );

  const room = await hostRoom({ ...options(), maxPeers: 1, holdTimeout: 250, onPeer: () => {} }),
    first = await joinRoom({ ...options(), secret: room.secret, host: room.host });

  await assert.rejects(
    joinRoom({ ...options(), secret: room.secret, host: room.host }),
    RoomRefused
  );

  // A place that empties can be taken again.
  first.close();
  await tick();

  // One held only by a connection that never opened is kept for a while, and then given to whoever comes next.
  FakeConnection.connects = false;

  await assert.rejects(
    joinRoom({ ...options(), secret: room.secret, host: room.host, connectTimeout: 60 }),
    ConnectionFailed
  );

  FakeConnection.connects = true;

  await assert.rejects(
    joinRoom({ ...options(), secret: room.secret, host: room.host }),
    RoomRefused
  );
  await tick(250);

  const second = await joinRoom({ ...options(), secret: room.secret, host: room.host });

  second.close();
  await tick();

  FakeConnection.connects = false;

  await assert.rejects(
    joinRoom({ ...options(), secret: room.secret, host: room.host, connectTimeout: 80 }),
    ConnectionFailed
  );

  FakeConnection.connects = true;
  room.close();

  // The wrong application's room is nobody's.
  await assert.rejects(
    joinRoom({ ...options('other'), secret: room.secret, host: room.host, timeout: 100 }),
    RoomNotFound
  );

  assert.equal(open(), 0);
});

test('a room closed, or a join given up, while a connection is being made leaves nothing behind', async () => {
  const peers: Peer[] = [];

  FakeConnection.connects = false;

  const room = await hostRoom({ ...options(), onPeer: (peer) => peers.push(peer) }),
    stop = new AbortController(),
    joining = joinRoom({
      ...options(),
      secret: room.secret,
      host: room.host,
      signal: stop.signal,
    });

  // Answered, and now waiting for a connection that isn't coming.
  await tick(100);
  assert.equal(open(), 2);

  stop.abort(new Error('Given up.'));

  await assert.rejects(joining, /Given up/);

  room.close();
  await tick();

  assert.equal(open(), 0);
  assert.equal(peers.length, 0);

  FakeConnection.connects = true;

  // And one given up before it began makes no connection at all.
  const before = made;

  await assert.rejects(
    joinRoom({ ...options(), secret: room.secret, host: room.host, signal: stop.signal }),
    /Given up/
  );

  assert.equal(made, before);
});

test('a flood of offers costs the room a bounded amount, and a joiner part-way in keeps its place', async () => {
  const warnings: string[] = [],
    peers: Peer[] = [],
    room = await hostRoom({
      ...options(),
      onPeer: (peer) => peers.push(peer),
      onWarning: (error) => warnings.push(error.message),
    }),
    { topic, key } = await deriveRoomKeys('test', room.secret),
    flood = new BroadcastChannel(
      `link-room:${Array.from(topic, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
    );

  FakeConnection.connects = false;

  for (let offer = 0; offer < 300; offer++) {
    flood.postMessage({
      kind: 'offer',
      from: 'flood',
      offer: await seal(key, 'offer', { v: 1, id: `flood-${offer}`, sdp: 'nowhere' }),
    });
  }

  await tick(200);

  FakeConnection.connects = true;

  const host = await joinRoom({ ...options(), secret: room.secret, host: room.host });

  await tick();

  assert.equal(peers.length, 1);
  assert.equal(warnings.filter((warning) => warning.includes('more offers')).length, 1);

  host.close();
  room.close();
  await tick();

  // In a room with one place, offers that arrive while a joiner is connecting don't take the place from it.
  const small = await hostRoom({ ...options('small'), maxPeers: 1, onPeer: () => {} }),
    keys = await deriveRoomKeys('small', small.secret),
    crowd = new BroadcastChannel(
      `link-room:${Array.from(keys.topic, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
    ),
    offers = await Promise.all(
      Array.from({ length: 20 }, (_, offer) =>
        seal(keys.key, 'offer', { v: 1, id: `crowd-${offer}`, sdp: 'nowhere' })
      )
    );

  let crowded = false;

  // The crowd's offers go out the moment the joiner's is heard, so they reach the host while it is answering.
  crowd.onmessage = ({ data }): void => {
    if (data?.kind !== 'offer' || crowded) {
      return;
    }

    crowded = true;
    offers.forEach((offer) => crowd.postMessage({ kind: 'offer', from: 'crowd', offer }));
  };

  const joining = joinRoom({ ...options('small'), secret: small.secret, host: small.host });

  (await joining).close();
  assert.ok(crowded);

  crowd.close();
  flood.close();
  small.close();
  await tick();

  assert.equal(open(), 0);
});

test('a failed join says when both ends gave the same public address', () => {
  const failed = (mine: string, theirs: string): ConnectionFailed =>
    new ConnectionFailed('no', [`mine: ${mine}`, `theirs: ${theirs}`, 'host a to host b: in-progress']);

  assert.ok(
    failed(
      '192.168.1.2 5000 typ host; 203.0.113.7 5000 typ srflx',
      'x.local 6000 typ host; 203.0.113.7 6000 typ srflx'
    ).sameNetwork
  );
  assert.ok(
    !failed('192.168.1.2 5000 typ host; 203.0.113.7 5000 typ srflx', '198.51.100.9 6000 typ srflx').sameNetwork
  );
  // The same local address behind two different routers says nothing.
  assert.ok(!failed('192.168.1.2 5000 typ host', '192.168.1.2 6000 typ host').sameNetwork);
  assert.ok(!new ConnectionFailed('no').sameNetwork);
});
