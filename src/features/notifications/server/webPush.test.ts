import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Notice } from '../core/notices.ts';
import { noticeIn, PUSH_BYTES, pushOf } from '../core/push.ts';
import { fromBase64Url, toBase64Url } from '../core/subscription.ts';
import { decrypt, standInPushService } from '../../../../tests/push-service.ts';
import { deliver, pushKeyOf } from './webPush.ts';

const NOTICE = {
  title: 'Ada Park',
  body: 'Trip photos',
  tag: 'personal:mail:1',
  navigate: '/?open=personal:mail:1',
};

/** A sealed push's bytes: its header with the sender's key, its one padded record, and its tag. */
const SEALED_BYTES = 21 + 65 + PUSH_BYTES + 16;

describe('a push', () => {
  test('opens on the stand-in device as RFC 8291’s worked example does, so a browser reads it', async () => {
    // The example's receiver and the message it was sent. What reaches the stand-in below is then
    // what a browser would read.
    const rfc = {
      auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      d: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
      public:
        'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      body:
        'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
        'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
        'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    };
    const opened = await decrypt(
      fromBase64Url(rfc.body),
      await ecdhKey(rfc.d, rfc.public),
      fromBase64Url(rfc.public),
      fromBase64Url(rfc.auth),
    );
    expect(new TextDecoder().decode(opened)).toBe('When I grow up, I want to be a watermelon');
  });

  test('reaches the device sealed for it, signed with the deployment’s key for a day at most', async () => {
    const service = await standInPushService();
    const key = await pushKeyOf(await pemOf(), 'operator@example.com');
    const before = Math.floor(Date.now() / 1000);
    expect(await deliver(service.subscription, pushOf(NOTICE), key, service.post)).toBe('sent');
    const [received] = service.received;
    expect(received?.message).toEqual(pushOf(NOTICE));
    expect(received?.key).toBe(key.publicKey);
    expect(received?.claims).toMatchObject({
      aud: 'https://push.example',
      sub: 'mailto:operator@example.com',
    });
    expect(received!.claims.exp).toBeGreaterThan(before);
    expect(received!.claims.exp).toBeLessThanOrEqual(before + 24 * 60 * 60);
    expect([received?.ttl, received?.urgency]).toEqual(['86400', 'normal']);
  });

  test('is padded to one size, so its size says nothing of what it says', async () => {
    const service = await standInPushService();
    const key = await pushKeyOf(await pemOf(), 'operator@example.com');
    for (const body of ['Hi', 'A much longer preview of what the message says, word after word.']) {
      await deliver(service.subscription, pushOf({ ...NOTICE, body }), key, service.post);
    }
    expect(service.received.map(({ body }) => body.byteLength)).toEqual([
      SEALED_BYTES,
      SEALED_BYTES,
    ]);
  });

  test('that couldn’t be padded to that size is never sent', async () => {
    const service = await standInPushService();
    const key = await pushKeyOf(await pemOf(), 'operator@example.com');
    const tag = `personal:mail:${'x'.repeat(PUSH_BYTES)}`;
    expect(await deliver(service.subscription, pushOf({ ...NOTICE, tag }), key, service.post)).toBe(
      'failed',
    );
    expect(service.received).toEqual([]);
  });

  test('names its conversation by Topic, so a newer push about it replaces one still waiting', async () => {
    const service = await standInPushService();
    const key = await pushKeyOf(await pemOf(), 'operator@example.com');
    for (const notice of [
      NOTICE,
      { ...NOTICE, body: 'Re: Trip photos' },
      { ...NOTICE, tag: 'news' },
    ]) {
      await deliver(service.subscription, pushOf(notice), key, service.post);
    }
    const [first, newer, other] = service.received.map(({ topic }) => topic);
    expect(first).toMatch(/^[\w-]{32}$/);
    expect(newer).toBe(first);
    expect(other).not.toBe(first);
  });

  test('fares by the push service’s answer, which decides what becomes of the device', async () => {
    const service = await standInPushService();
    const key = await pushKeyOf(await pemOf(), 'operator@example.com');
    const fared = async (status: number) => {
      service.answer(status);
      return deliver(service.subscription, pushOf(NOTICE), key, service.post);
    };
    expect(await fared(202)).toBe('sent');
    expect(await fared(404)).toBe('gone');
    expect(await fared(410)).toBe('gone');
    expect(await fared(401)).toBe('refused');
    expect(await fared(403)).toBe('refused');
    expect(await fared(413)).toBe('failed');
    expect(await fared(429)).toBe('failed');
    expect(await fared(503)).toBe('failed');
    const unreachable = () => Promise.reject(new TypeError('fetch failed'));
    expect(await deliver(service.subscription, pushOf(NOTICE), key, unreachable)).toBe('failed');
  });
});

describe('tests/push-interop.json, the push the iPhone app tests its decryption against', () => {
  type Fixture = {
    device: { privateKey: string; p256dh: string; auth: string };
    body: string;
    plaintext: string;
    paddedBytes: number;
    shows: Notice;
    apns: { p: string };
  };
  const fixture = async () =>
    JSON.parse(
      await readFile(join(import.meta.dir, '../../../../tests/push-interop.json'), 'utf8'),
    ) as Fixture;
  const opened = async ({ device }: Fixture, body: Uint8Array<ArrayBuffer>) =>
    new TextDecoder().decode(
      await decrypt(
        body,
        await ecdhKey(device.privateKey, device.p256dh),
        fromBase64Url(device.p256dh),
        fromBase64Url(device.auth),
      ),
    );

  test('opens with its keys to the notice it shows, padded to the size every push is', async () => {
    const pushed = await fixture();
    const body = Uint8Array.fromBase64(pushed.body);
    expect(await opened(pushed, body)).toBe(pushed.plaintext);
    expect(noticeIn(JSON.parse(pushed.plaintext))).toEqual(pushed.shows);
    expect([body.byteLength, pushed.paddedBytes]).toEqual([SEALED_BYTES, PUSH_BYTES]);
  });

  test('is still what the Mailroom sends, so the app is tested against what it will receive', async () => {
    const pushed = await fixture();
    expect(JSON.stringify(pushOf(pushed.shows))).toBe(pushed.plaintext.trimEnd());
    const key = await pushKeyOf(await pemOf(), 'operator@example.com');
    const subscription = { endpoint: 'https://push.example/', keys: pushed.device };
    let sent = new Uint8Array();
    const post = async (request: Request) => {
      sent = new Uint8Array(await request.arrayBuffer());
      return new Response(null, { status: 201 });
    };
    await deliver(subscription, pushOf(pushed.shows), key, post);
    const header = (body: Uint8Array) => [...body.slice(16, 21)];
    expect(header(sent)).toEqual(header(Uint8Array.fromBase64(pushed.body)));
    expect(sent.byteLength).toBe(SEALED_BYTES);
    expect(await opened(pushed, sent)).toBe(pushed.plaintext);
  });

  test('fits APNs’ 4,096 bytes once the publisher’s relay wraps it', async () => {
    const pushed = await fixture();
    expect(pushed.apns.p).toBe(pushed.body);
    expect(new TextEncoder().encode(JSON.stringify(pushed.apns)).byteLength).toBeLessThanOrEqual(
      4_096,
    );
  });
});

describe('the deployment’s push key', () => {
  test('reads as openssl genpkey writes it, as the deploy makes it', async () => {
    const made = Bun.spawnSync([
      'openssl',
      'genpkey',
      '-algorithm',
      'EC',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
    ]);
    expect(made.exitCode).toBe(0);
    const key = await pushKeyOf(made.stdout.toString(), 'operator@example.com');
    expect(fromBase64Url(key.publicKey)).toHaveLength(65);
    expect(fromBase64Url(key.privateKey)).toHaveLength(32);
    expect(key.subject).toBe('mailto:operator@example.com');
  });

  test('reads on one line, as a .dev.vars line holds it', async () => {
    const pem = await pemOf();
    expect(await pushKeyOf(pem.replaceAll('\n', ''), 'operator@example.com')).toEqual(
      await pushKeyOf(pem, 'operator@example.com'),
    );
  });

  test('gives the public half browsers subscribe with', async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const key = await pushKeyOf(await pemOf(pair.privateKey), 'operator@example.com');
    expect(fromBase64Url(key.publicKey)).toEqual(
      new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer),
    );
  });

  test('refuses a key that isn’t P-256', async () => {
    const other = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, [
      'sign',
    ])) as CryptoKeyPair;
    await expect(
      pushKeyOf(await pemOf(other.privateKey), 'operator@example.com'),
    ).rejects.toThrow();
  });
});

/** A private key as PEM, a new P-256 one unless given. */
async function pemOf(key?: CryptoKey): Promise<string> {
  const privateKey =
    key ??
    (
      (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
        'sign',
      ])) as CryptoKeyPair
    ).privateKey;
  const der = new Uint8Array((await crypto.subtle.exportKey('pkcs8', privateKey)) as ArrayBuffer);
  const lines = der.toBase64().match(/.{1,64}/g)!;
  return ['-----BEGIN PRIVATE KEY-----', ...lines, '-----END PRIVATE KEY-----', ''].join('\n');
}

/** A P-256 ECDH private key from its scalar and uncompressed public point, base64url. */
function ecdhKey(d: string, point: string): Promise<CryptoKey> {
  const bytes = fromBase64Url(point);
  const coordinate = (from: number) => toBase64Url(bytes.slice(from, from + 32));
  return crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', d, x: coordinate(1), y: coordinate(33) },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );
}
