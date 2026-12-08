// The room link, and what is made from the secret it carries.
//
// A room is named by a random secret, which goes in the link's fragment so it is never sent to the page's server
// (RFC 3986 §3.5). Nothing else names the room: the topic peers meet under at the rendezvous and the key their
// offers and answers are sealed with are both derived from the secret with HKDF (RFC 5869), so a rendezvous sees
// the topic and sealed text, and can work out neither the secret nor the key from them.

const encoder = new TextEncoder(),
  decoder = new TextDecoder();

export const toBase64Url = (bytes: Uint8Array): string =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

export const fromBase64Url = (text: string): Uint8Array => {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
    throw new TypeError('Not base64url text.');
  }

  return Uint8Array.from(
    atob(text.replace(/-/g, '+').replace(/_/g, '/')),
    (character) => character.charCodeAt(0)
  );
};

/** The fewest bytes a room secret may have: 128 bits, so it can't be guessed. */
export const minimumSecretBytes = 16;

export const createRoomSecret = (bytes: number = minimumSecretBytes): string =>
  toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));

export type RoomLinkDetails = {
  secret: string;
  // Which host to believe: the id of the key its answers are signed with (`hostIdOf`).
  host: string;
  // Where to meet, when it isn't where the page would look by itself: rendezvous addresses, in the order to try.
  via: string[];
};

/**
 * The link to a room: `page` with the secret, and any rendezvous addresses that differ from the page's defaults, in
 * its fragment. What the fragment already holds under other names is kept.
 */
export const roomLink = (
  page: string | URL,
  { secret, host, via = [] }: { secret: string; host: string; via?: string[] },
  parameter: string = 'room'
): string => {
  const url = new URL(page),
    fragment = new URLSearchParams(url.hash.replace(/^#/, ''));

  fragment.set(parameter, `${secret}.${host}`);
  fragment.delete('via');
  via.forEach((address) => fragment.append('via', address));

  url.hash = fragment.toString();

  return url.toString();
};

/** What a link says of its room, or `null` when it isn't a room link. */
export const readRoomLink = (
  link: string | URL,
  parameter: string = 'room'
): RoomLinkDetails | null => {
  const fragment = new URLSearchParams(new URL(link).hash.replace(/^#/, '')),
    [secret, host, ...rest] = (fragment.get(parameter) ?? '').split('.');

  if (!secret || !host || rest.length > 0) {
    return null;
  }

  return { secret, host, via: fragment.getAll('via') };
};

export type RoomKeys = {
  // What the room's peers meet under: 20 bytes, the size of a BitTorrent info-hash, which a tracker takes.
  topic: Uint8Array;
  // What offers and answers are sealed with (AES-256-GCM).
  key: CryptoKey;
};

/**
 * The topic and the sealing key for a room. `appId` keeps one application's rooms apart from another's that happen
 * to share a rendezvous: it is the HKDF salt, so the same secret gives each application its own topic and key.
 */
export const deriveRoomKeys = async (
  appId: string,
  secret: string
): Promise<RoomKeys> => {
  const material = fromBase64Url(secret);

  if (material.length < minimumSecretBytes) {
    throw new RangeError(
      `A room secret is at least ${minimumSecretBytes} bytes, and this one is ${material.length}.`
    );
  }

  const base = await crypto.subtle.importKey(
      'raw',
      material as BufferSource,
      'HKDF',
      false,
      ['deriveBits', 'deriveKey']
    ),
    parameters = (info: string): HkdfParams => ({
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(appId),
      info: encoder.encode(`link-room/1/${info}`),
    });

  return {
    topic: new Uint8Array(
      await crypto.subtle.deriveBits(parameters('topic'), base, 160)
    ),
    key: await crypto.subtle.deriveKey(
      parameters('seal'),
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    ),
  };
};

/** Which way a sealed message goes: bound into it, so an offer can't be handed back as an answer. */
export type Direction = 'offer' | 'answer';

/** Seals `value` so that only a holder of the room's key can read it, or change it unnoticed. */
export const seal = async (
  key: CryptoKey,
  direction: Direction,
  value: unknown
): Promise<string> => {
  const iv = crypto.getRandomValues(new Uint8Array(12)),
    sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(direction) },
        key,
        encoder.encode(JSON.stringify(value))
      )
    ),
    whole = new Uint8Array(iv.length + sealed.length);

  whole.set(iv);
  whole.set(sealed, iv.length);

  return toBase64Url(whole);
};

/** What `seal` sealed, or `null` when the text wasn't sealed with this key for this direction. */
export const unseal = async (
  key: CryptoKey,
  direction: Direction,
  text: string
): Promise<unknown> => {
  try {
    const whole = fromBase64Url(text);

    return JSON.parse(
      decoder.decode(
        await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: whole.subarray(0, 12) as BufferSource,
            additionalData: encoder.encode(direction),
          },
          key,
          whole.subarray(12) as BufferSource
        )
      )
    );
  } catch {
    return null;
  }
};

// The host's identity.
//
// The room's key is shared by everyone the link was given to, so it can't say which of them is the host: any of them
// could answer a newcomer's offer first and sit between that newcomer and the game. So the host also has a signing key
// of its own. The link names it, by a hash of its public half, and a joiner believes only an answer that key signed.
// The signature covers the offer it answers and the answer's description, fingerprint and all, so it can't be moved
// to another connection.

const SIGNING = { name: 'ECDSA', namedCurve: 'P-256' } as const,
  SIGNATURE = { name: 'ECDSA', hash: 'SHA-256' } as const;

export type HostIdentity = CryptoKeyPair;

export const createHostIdentity = (): Promise<HostIdentity> =>
  crypto.subtle.generateKey(SIGNING, false, ['sign', 'verify']);

const publicKeyOf = async ({ publicKey }: HostIdentity): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.exportKey('raw', publicKey));

const idOfKey = async (publicKey: Uint8Array): Promise<string> =>
  toBase64Url(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', publicKey as BufferSource)
    ).subarray(0, 16)
  );

/** The name a link gives a host's key: the first 128 bits of the SHA-256 of its public half. */
export const hostIdOf = async (identity: HostIdentity): Promise<string> =>
  idOfKey(await publicKeyOf(identity));

export type Signed = {
  // The signer's public key, and its signature of what was signed, both base64url.
  key: string;
  signature: string;
};

export const sign = async (
  identity: HostIdentity,
  value: unknown
): Promise<Signed> => ({
  key: toBase64Url(await publicKeyOf(identity)),
  signature: toBase64Url(
    new Uint8Array(
      await crypto.subtle.sign(
        SIGNATURE,
        identity.privateKey,
        encoder.encode(JSON.stringify(value))
      )
    )
  ),
});

/** Whether `signed` is the signature of `value` by the host a link names as `hostId`. */
export const verify = async (
  hostId: string,
  signed: Partial<Signed> | undefined,
  value: unknown
): Promise<boolean> => {
  try {
    if (typeof signed?.key !== 'string' || typeof signed.signature !== 'string') {
      return false;
    }

    const raw = fromBase64Url(signed.key);

    if ((await idOfKey(raw)) !== hostId) {
      return false;
    }

    return await crypto.subtle.verify(
      SIGNATURE,
      await crypto.subtle.importKey('raw', raw as BufferSource, SIGNING, false, [
        'verify',
      ]),
      fromBase64Url(signed.signature) as BufferSource,
      encoder.encode(JSON.stringify(value))
    );
  } catch {
    return false;
  }
};
