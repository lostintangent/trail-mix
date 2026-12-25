import { vapidHeaders } from '@block65/webcrypto-web-push';
import { PUSH_BYTES, type PushMessage } from '../core/push.ts';
import { fromBase64Url, toBase64Url, type Subscription } from '../core/subscription.ts';

/**
 * Web Push from the Mailroom: a notice encrypted for one device (RFC 8291) and signed with the
 * deployment's key (VAPID, RFC 8292), posted to the push service that device subscribed through.
 */

/** The deployment's push key, base64url: its public half, and the private scalar that signs. */
export type PushKey = { publicKey: string; privateKey: string; subject: string };

/** How a push fared, which decides what happens to the device that was to receive it. */
type Delivery =
  /** The push service took it. */
  | 'sent'
  /** The subscription has ended, so the device is forgotten. */
  | 'gone'
  /** The push service refused the deployment's key. The device stays: the fault is ours. */
  | 'refused'
  /** Anything else, which costs this one notice and nothing more. */
  | 'failed';

/** How long a push service holds a notice for a device that's away. Apple requires one. */
const KEEP_S = 24 * 60 * 60;

/**
 * The push key in the deployment's `PUSH_KEY`, a P-256 private key in PKCS #8 PEM, as `openssl
 * genpkey` writes it, with its JWT subject: the operator's address, which push services contact.
 */
export async function pushKeyOf(pem: string, operator: string): Promise<PushKey> {
  const der = Uint8Array.fromBase64(pem.replace(/-----[^-]+-----/g, ''));
  const key = await crypto.subtle.importKey(
    'pkcs8',
    der,
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign'],
  );
  const { d, x, y } = (await crypto.subtle.exportKey('jwk', key)) as JsonWebKey;
  if (!d || !x || !y) throw new Error('PUSH_KEY isn’t a P-256 private key.');
  const point = new Uint8Array([4, ...fromBase64Url(x), ...fromBase64Url(y)]);
  return { publicKey: toBase64Url(point), privateKey: d, subject: `mailto:${operator}` };
}

/**
 * Posts a notice to one device, through `post`, which is `fetch` but in a test. Its Topic is a hash
 * of its tag, so a push service holding several for a device that's away keeps only the newest
 * about each conversation, and the publisher's relay can collapse them on an iPhone.
 */
export async function deliver(
  to: Subscription,
  message: PushMessage,
  key: PushKey,
  post: (request: Request) => Promise<Response> = fetch,
): Promise<Delivery> {
  const plaintext = new TextEncoder().encode(JSON.stringify(message));
  if (plaintext.byteLength >= PUSH_BYTES) return 'failed';
  const [{ headers }, body, topic] = await Promise.all([
    vapidHeaders({ endpoint: to.endpoint, expirationTime: null, keys: to.keys }, key),
    sealed(plaintext, to),
    topicOf(message.notification.tag),
  ]);
  const request = new Request(to.endpoint, {
    method: 'POST',
    headers: {
      ...headers,
      ttl: String(KEEP_S),
      urgency: 'normal',
      topic,
      'content-encoding': 'aes128gcm',
      'content-type': 'application/octet-stream',
    },
    body,
  });
  try {
    return deliveryOf((await post(request)).status);
  } catch {
    return 'failed';
  }
}

/**
 * A push's plaintext sealed for one device (RFC 8291): a single aes128gcm record (RFC 8188),
 * padded with zeroes after its delimiter to `PUSH_BYTES`, under a key agreed between the device's
 * and one made for this push alone.
 */
async function sealed(plaintext: Uint8Array, to: Subscription): Promise<Uint8Array<ArrayBuffer>> {
  const device = fromBase64Url(to.keys.p256dh);
  const ours = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, [
    'deriveBits',
  ])) as CryptoKeyPair;
  const ourPublic = new Uint8Array(
    (await crypto.subtle.exportKey('raw', ours.publicKey)) as ArrayBuffer,
  );
  const theirs = await crypto.subtle.importKey(
    'raw',
    device,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  // Workers' types name the member `$public`, after their binding, but it is `public` at run time.
  const ecdh = { name: 'ECDH', public: theirs } as Parameters<SubtleCrypto['deriveBits']>[0];
  const shared = new Uint8Array(await crypto.subtle.deriveBits(ecdh, ours.privateKey, 256));
  const keyInfo = concat(text('WebPush: info\0'), device, ourPublic);
  const ikm = await hkdf(fromBase64Url(to.keys.auth), shared, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, text('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, text('Content-Encoding: nonce\0'), 12);
  const record = new Uint8Array(PUSH_BYTES);
  record.set(plaintext);
  record[plaintext.byteLength] = 2;
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, record);
  // The header: the salt, the record size, which only has to exceed the one record, and our key.
  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = ourPublic.byteLength;
  return concat(header, ourPublic, new Uint8Array(ciphertext));
}

/** The record size a push's header names, as browsers send it. */
const RECORD_SIZE = 4_096;

/** A push's Topic: 32 base64url characters of its tag's SHA-256, as RFC 8030 allows. */
async function topicOf(tag: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', text(tag)));
  return toBase64Url(digest.slice(0, 24));
}

/** How a push fared, by the push service's answer (RFC 8030). */
function deliveryOf(status: number): Delivery {
  if (status >= 200 && status < 300) return 'sent';
  if (status === 404 || status === 410) return 'gone';
  if (status === 401 || status === 403) return 'refused';
  return 'failed';
}

async function hkdf(
  salt: Uint8Array<ArrayBuffer>,
  ikm: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  bytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const material = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const derived = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info },
    material,
    bytes * 8,
  );
  return new Uint8Array(derived);
}

// Copied, so it is backed by an ArrayBuffer of its own, as WebCrypto's types ask.
const text = (value: string) => new Uint8Array(new TextEncoder().encode(value));

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.byteLength;
  }
  return joined;
}
