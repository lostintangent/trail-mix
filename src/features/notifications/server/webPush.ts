import { encryptNotification, vapidHeaders } from '@block65/webcrypto-web-push';
import { exportJWK, importPKCS8 } from 'jose';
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
  const key = await importPKCS8(pem.trim(), 'ES256', { extractable: true });
  const { d, x, y } = await exportJWK(key);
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
  const json = new TextEncoder().encode(JSON.stringify(message));
  if (json.byteLength >= PUSH_BYTES) return 'failed';
  // Spaces after the JSON, which its readers skip, pad every push to one size with its delimiter.
  const plaintext = new Uint8Array(PUSH_BYTES - 1).fill(0x20);
  plaintext.set(json);
  const subscription = { endpoint: to.endpoint, expirationTime: null, keys: to.keys };
  const [{ headers }, body, topic] = await Promise.all([
    vapidHeaders(subscription, key),
    encryptNotification(subscription, plaintext, { pad: false }),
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

/** A push's Topic: 32 base64url characters of its tag's SHA-256, as RFC 8030 allows. */
async function topicOf(tag: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tag)),
  );
  return toBase64Url(digest.slice(0, 24));
}

/** How a push fared, by the push service's answer (RFC 8030). */
function deliveryOf(status: number): Delivery {
  if (status >= 200 && status < 300) return 'sent';
  if (status === 404 || status === 410) return 'gone';
  if (status === 401 || status === 403) return 'refused';
  return 'failed';
}
