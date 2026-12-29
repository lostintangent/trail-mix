import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';
import { vapidHeaders } from '@block65/webcrypto-web-push';
import { jwtVerify, SignJWT, UnsecuredJWT, type JWTPayload } from 'jose';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pushOf } from '../src/features/notifications/core/push.ts';
import { deliver, type PushKey } from '../src/features/notifications/server/webPush.ts';
import { decrypt } from '../tests/push-service.ts';
import { relay, type Relay } from './relay.ts';

const URL_SAFE = { alphabet: 'base64url', omitPadding: true } as const;
const NOW = Date.parse('2026-11-11T08:00:00Z');
const TOPIC = 'mx.trl.TrailMix';
const DEVICE = 'ab'.repeat(32);
const REGISTRATION = 'e-g00hew8kIRIvpTipThmQ';
const NOTICE = { title: 'Ada Park', body: 'Trip photos', tag: 'personal:1', navigate: '/?open=1' };

/** The push from `tests/push-interop.json`, its device's keys and the payload Apple should get. */
type Fixture = {
  device: { privateKey: string; p256dh: string; auth: string };
  body: string;
  plaintext: string;
  apns: unknown;
};
const fixture = JSON.parse(
  await readFile(join(import.meta.dir, '../tests/push-interop.json'), 'utf8'),
) as Fixture;

/** A deployment's push key, as the Mailroom holds it and as a test signs with it by hand. */
async function deploymentKey() {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const point = new Uint8Array(
    (await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer,
  );
  const { d } = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey;
  const key: PushKey = {
    publicKey: point.toBase64(URL_SAFE),
    privateKey: d!,
    subject: 'mailto:operator@example.com',
  };
  return { key, signer: pair.privateKey };
}

/** Apple's key for its push service, as a `.p8` holds it, and its public half, which Apple keeps. */
async function appleKey() {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const der = new Uint8Array(
    (await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer,
  );
  const lines = der.toBase64().match(/.{1,64}/g)!;
  const pem = ['-----BEGIN PRIVATE KEY-----', ...lines, '-----END PRIVATE KEY-----', ''].join('\n');
  return { pem, publicKey: pair.publicKey };
}

/** What Apple's push service received: where, its headers, its JSON, and its provider token. */
type Notification = {
  url: string;
  headers: Record<string, string>;
  payload: { p: string; r: string };
  token: { jwt: string; header: unknown; claims: unknown };
};

/**
 * Apple's push service, as far as the relay meets it. It checks each provider token against the
 * publisher's public key as Apple does, records each notification, and answers 200 until the test
 * says otherwise.
 */
function standInApple(publisher: CryptoKey) {
  const received: Notification[] = [];
  let answer = () => new Response(null, { status: 200 });
  return {
    received,
    answers(status: number, reason?: string) {
      answer = () =>
        reason ? Response.json({ reason }, { status }) : new Response(null, { status });
    },
    fails() {
      answer = () => {
        throw new TypeError('Network connection lost.');
      };
    },
    apple: async (url: string, init: RequestInit): Promise<Response> => {
      const headers = Object.fromEntries(new Headers(init.headers));
      const jwt = /^bearer (.+)$/.exec(headers.authorization ?? '')?.[1] ?? '';
      const verified = await jwtVerify(jwt, publisher).catch(() => undefined);
      if (!verified) return Response.json({ reason: 'InvalidProviderToken' }, { status: 403 });
      received.push({
        url,
        headers,
        payload: JSON.parse(init.body as string) as Notification['payload'],
        token: { jwt, header: verified.protectedHeader, claims: verified.payload },
      });
      return answer();
    },
  };
}

/** The relay's bindings: a store of ended registrations, and a limit counting each network. */
function bindings() {
  const revoked = new Map<string, string>();
  const counted = new Map<string, number>();
  const REVOKED = {
    get: (key: string) => Promise.resolve(revoked.get(key) ?? null),
    put: (key: string, value: string) => Promise.resolve(void revoked.set(key, value)),
  };
  const REVOKES = {
    limit: ({ key }: { key: string }) => {
      counted.set(key, (counted.get(key) ?? 0) + 1);
      return Promise.resolve({ success: counted.get(key)! <= 10 });
    },
  };
  return { revoked, REVOKED: REVOKED as never, REVOKES: REVOKES as never };
}

/** A relay at push.trl.mx with Apple's key, a stand-in Apple, and a deployment that pushes to it. */
async function relayWithKey(settings: Partial<Relay> = {}) {
  const apple = await appleKey();
  const stand = standInApple(apple.publicKey);
  const stored = bindings();
  const env: Relay = {
    VERSION: 'c0ffee',
    APNS_TOPIC: TOPIC,
    APNS_KEY_ID: 'ABC123DEFG',
    APNS_TEAM_ID: 'DEF123GHIJ',
    APNS_KEY: apple.pem,
    ...stored,
    ...settings,
  };
  const deployment = await deploymentKey();
  const ask = (request: Request) => relay(request, env, stand.apple);
  const endpoint = (registration = REGISTRATION, environment = 'sandbox') =>
    `https://push.trl.mx/push/${environment}/${DEVICE}/${deployment.key.publicKey}/${registration}`;
  return { env, stand, stored, deployment, ask, endpoint };
}

type Relaying = Awaited<ReturnType<typeof relayWithKey>>;

/** What a test changes of a push: where it goes, its body, and headers set, or left out as null. */
type Changes = {
  to?: string;
  body?: Uint8Array;
  [header: string]: string | Uint8Array | null | undefined;
};

/** A push as the Mailroom posts one, with its VAPID header, and any of it changed. */
async function pushed(
  { deployment, endpoint }: Relaying,
  { to = endpoint(), body = Uint8Array.fromBase64(fixture.body), ...headers }: Changes = {},
): Promise<Request> {
  const { headers: vapid } = await vapidHeaders(
    { endpoint: to, expirationTime: null, keys: { p256dh: '', auth: '' } },
    deployment.key,
  );
  const sent = new Headers({
    ...vapid,
    ttl: '86400',
    urgency: 'normal',
    topic: 'a'.repeat(32),
    'content-encoding': 'aes128gcm',
  });
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) sent.delete(name);
    else if (typeof value === 'string') sent.set(name, value);
  }
  return new Request(to, { method: 'POST', headers: sent, body: new Uint8Array(body) });
}

/** A VAPID header signed by `signer`, naming the key `k`, with these claims. */
async function signedBy(signer: CryptoKey, k: string, claims: JWTPayload) {
  const t = await new SignJWT(claims).setProtectedHeader({ typ: 'JWT', alg: 'ES256' }).sign(signer);
  return `vapid t=${t}, k=${k}`;
}

// The relay logs each refusal from Apple for the publisher, which the tests ask for on purpose.
const logged = spyOn(console, 'error').mockImplementation(() => {});
beforeEach(() => setSystemTime(NOW));
afterEach(() => setSystemTime());
afterAll(() => logged.mockRestore());

describe('a push', () => {
  test('reaches Apple as the payload the iPhone app is tested against', async () => {
    const relaying = await relayWithKey();
    const answer = await relaying.ask(await pushed(relaying));

    expect(answer.status).toBe(201);
    expect(answer.headers.get('ttl')).toBe('86400');
    const [notification] = relaying.stand.received;
    expect(notification?.payload).toEqual(fixture.apns as Notification['payload']);
    expect(notification?.url).toBe(`https://api.sandbox.push.apple.com/3/device/${DEVICE}`);
  });

  test('from the Mailroom opens on the device to the notice it sent', async () => {
    const relaying = await relayWithKey();
    const { device } = fixture;
    const subscription = {
      endpoint: relaying.endpoint(REGISTRATION, 'production'),
      keys: { p256dh: device.p256dh, auth: device.auth },
    };

    expect(await deliver(subscription, pushOf(NOTICE), relaying.deployment.key, relaying.ask)).toBe(
      'sent',
    );
    const [notification] = relaying.stand.received;
    expect(notification?.url).toBe(`https://api.push.apple.com/3/device/${DEVICE}`);
    const point = Uint8Array.fromBase64(device.p256dh, { alphabet: 'base64url' });
    const coordinate = (from: number) => point.slice(from, from + 32).toBase64(URL_SAFE);
    const devicePrivate = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', d: device.privateKey, x: coordinate(1), y: coordinate(33) },
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits'],
    );
    const opened = await decrypt(
      Uint8Array.fromBase64(notification!.payload.p),
      devicePrivate,
      point,
      Uint8Array.fromBase64(device.auth, { alphabet: 'base64url' }),
    );
    expect(JSON.parse(new TextDecoder().decode(opened))).toEqual(pushOf(NOTICE));
  });

  test('is an alert for the app, kept as long as its TTL says, and urgent unless it says low', async () => {
    const relaying = await relayWithKey();
    const headersFor = async (changed: Changes) => {
      await relaying.ask(await pushed(relaying, changed));
      return relaying.stand.received.at(-1)!.headers;
    };

    expect(await headersFor({})).toMatchObject({
      'apns-push-type': 'alert',
      'apns-topic': TOPIC,
      'apns-expiration': String(NOW / 1000 + 86_400),
      'apns-priority': '10',
    });
    // A TTL of 0 asks for now or never, which Apple's expiration of 0 means.
    expect((await headersFor({ ttl: '0' }))['apns-expiration']).toBe('0');
    expect((await headersFor({ urgency: 'high' }))['apns-priority']).toBe('10');
    expect((await headersFor({ urgency: null }))['apns-priority']).toBe('10');
    expect((await headersFor({ urgency: 'low' }))['apns-priority']).toBe('5');
    expect((await headersFor({ urgency: 'very-low' }))['apns-priority']).toBe('5');
    // Apple keeps a notification for a month at most, and the relay says what it kept.
    const answer = await relaying.ask(await pushed(relaying, { ttl: '99999999' }));
    expect(answer.headers.get('ttl')).toBe(String(30 * 24 * 60 * 60));
  });

  test('collapses on its registration and Topic together, so two registrations never collapse', async () => {
    const relaying = await relayWithKey();
    const collapse = async (registration: string, topic: string | null) => {
      await relaying.ask(await pushed(relaying, { to: relaying.endpoint(registration), topic }));
      return relaying.stand.received.at(-1)!.headers['apns-collapse-id'];
    };
    const other = 'AAAAAAAAAAAAAAAAAAAAAA';

    const first = await collapse(REGISTRATION, 'conversation-one');
    expect(first).toHaveLength(43);
    expect(await collapse(REGISTRATION, 'conversation-one')).toBe(first);
    expect(await collapse(REGISTRATION, 'conversation-two')).not.toBe(first);
    expect(await collapse(other, 'conversation-one')).not.toBe(first);
    expect(await collapse(REGISTRATION, null)).toBeUndefined();
  });

  test('is refused unless the push key its endpoint names signed it for this relay, within a day', async () => {
    const relaying = await relayWithKey();
    const { signer, key } = relaying.deployment;
    const another = await deploymentKey();
    const fine = { aud: 'https://push.trl.mx', exp: NOW / 1000 + 3600, sub: 'mailto:a@b.c' };
    const refused = [
      // Another deployment's key, signing for itself or naming this one.
      await signedBy(another.signer, another.key.publicKey, fine),
      await signedBy(another.signer, key.publicKey, fine),
      await signedBy(signer, another.key.publicKey, fine),
      // For another push service, expired, or for too long.
      await signedBy(signer, key.publicKey, { ...fine, aud: 'https://fcm.googleapis.com' }),
      await signedBy(signer, key.publicKey, { ...fine, exp: NOW / 1000 }),
      await signedBy(signer, key.publicKey, { ...fine, exp: NOW / 1000 + 25 * 3600 }),
      `vapid t=${new UnsecuredJWT(fine).encode()}, k=${key.publicKey}`,
      `WebPush ${(await signedBy(signer, key.publicKey, fine)).slice(8)}`,
      null,
    ];

    for (const authorization of refused) {
      expect((await relaying.ask(await pushed(relaying, { authorization }))).status).toBe(403);
    }
    expect(relaying.stand.received).toEqual([]);
    const signed = await signedBy(signer, key.publicKey, fine);
    expect((await relaying.ask(await pushed(relaying, { authorization: signed }))).status).toBe(
      201,
    );
  });

  test('is refused, before Apple hears of it, when its headers or size break Web Push’s rules', async () => {
    const relaying = await relayWithKey();
    const statusOf = async (changed: Changes) =>
      (await relaying.ask(await pushed(relaying, changed))).status;

    expect(await statusOf({ ttl: null })).toBe(400);
    expect(await statusOf({ ttl: 'soon' })).toBe(400);
    expect(await statusOf({ topic: 'a'.repeat(33) })).toBe(400);
    expect(await statusOf({ topic: 'not/base64url' })).toBe(400);
    expect(await statusOf({ urgency: 'now' })).toBe(400);
    expect(await statusOf({ 'content-encoding': 'aesgcm' })).toBe(415);
    expect(await statusOf({ body: new Uint8Array() })).toBe(400);
    // 3,100 bytes is more than Apple's 4 KB once it is base64 in JSON.
    expect(await statusOf({ body: new Uint8Array(3_100) })).toBe(413);
    expect(await statusOf({ body: new Uint8Array(5_000) })).toBe(413);
    expect(relaying.stand.received).toEqual([]);
  });

  test('stops reading past 4 KB, so a push that never says its length can’t stream on', async () => {
    const relaying = await relayWithKey();
    let pulled = 0;
    const long = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 1_000) controller.close();
        else controller.enqueue(new Uint8Array(1_024));
      },
    });
    const { url, headers } = await pushed(relaying);
    const streamed = new Request(url, { method: 'POST', headers, body: long });

    expect(streamed.headers.has('content-length')).toBe(false);
    expect((await relaying.ask(streamed)).status).toBe(413);
    expect(pulled).toBeLessThan(10);
    expect(relaying.stand.received).toEqual([]);
  });

  test('maps Apple’s answer to Web Push’s, so the Mailroom forgets only a device Apple let go', async () => {
    const relaying = await relayWithKey();
    const after = async (status: number, reason?: string) => {
      relaying.stand.answers(status, reason);
      return (await relaying.ask(await pushed(relaying))).status;
    };

    expect(await after(200)).toBe(201);
    expect(await after(410, 'Unregistered')).toBe(410);
    expect(await after(400, 'BadDeviceToken')).toBe(410);
    expect(await after(400, 'DeviceTokenNotForTopic')).toBe(410);
    expect(await after(413, 'PayloadTooLarge')).toBe(413);
    expect(await after(400, 'BadCollapseId')).toBe(502);
    expect(await after(429, 'TooManyRequests')).toBe(502);
    expect(await after(500, 'InternalServerError')).toBe(502);
    expect(await after(301)).toBe(502);
    relaying.stand.fails();
    expect((await relaying.ask(await pushed(relaying))).status).toBe(502);
  });
});

describe('the provider token', () => {
  test('names the key and the team, and is dated to its half hour, so every isolate signs the same', async () => {
    const relaying = await relayWithKey();
    const tokenAt = async (at: number, by = relaying) => {
      setSystemTime(at);
      await by.ask(await pushed(by));
      return by.stand.received.at(-1)!.token;
    };

    const first = await tokenAt(NOW + 5 * 60_000);
    expect(first.header).toEqual({ alg: 'ES256', kid: 'ABC123DEFG' });
    expect(first.claims).toEqual({ iss: 'DEF123GHIJ', iat: NOW / 1000 });
    expect((await tokenAt(NOW + 29 * 60_000)).jwt).toBe(first.jwt);
    const elsewhere = await relayWithKey();
    expect((await tokenAt(NOW + 20 * 60_000, elsewhere)).claims).toEqual(first.claims);
    const renewed = await tokenAt(NOW + 31 * 60_000);
    expect(renewed.claims).toEqual({ iss: 'DEF123GHIJ', iat: NOW / 1000 + 30 * 60 });
  });
});

describe('without Apple’s key', () => {
  test('the relay answers each push plainly that it can’t deliver yet, and says so at /health', async () => {
    for (const unset of [
      { APNS_KEY: undefined },
      { APNS_KEY_ID: undefined },
      { APNS_TEAM_ID: undefined },
      { APNS_TOPIC: undefined },
      { APNS_KEY: '-----BEGIN PRIVATE KEY-----\nbm90IGEga2V5\n-----END PRIVATE KEY-----\n' },
    ]) {
      const relaying = await relayWithKey(unset);
      const answer = await relaying.ask(await pushed(relaying));
      expect([answer.status, await answer.text()]).toEqual([
        503,
        'This relay can’t deliver yet: it has no key for Apple.',
      ]);
      const health = await relaying.ask(new Request('https://push.trl.mx/health'));
      expect(await health.json()).toEqual({ version: 'c0ffee', delivers: false });
    }
    const relaying = await relayWithKey();
    const health = await relaying.ask(new Request('https://push.trl.mx/health'));
    expect(await health.json()).toEqual({ version: 'c0ffee', delivers: true });
  });
});

describe('ending a registration', () => {
  const revoke = (relaying: Relaying, registration: string, from = '203.0.113.7') =>
    relaying.ask(
      new Request(`https://push.trl.mx/registrations/${registration}`, {
        method: 'DELETE',
        headers: { 'cf-connecting-ip': from },
      }),
    );
  const ids = (count: number, prefix: string) =>
    Array.from(
      { length: count },
      (_, i) => `${prefix}${String(i).padStart(22 - prefix.length, '0')}`,
    );

  test('answers each push for it after with 410, and never asks Apple', async () => {
    const relaying = await relayWithKey();
    expect((await revoke(relaying, REGISTRATION)).status).toBe(204);

    const answer = await relaying.ask(await pushed(relaying));
    expect(answer.status).toBe(410);
    expect(relaying.stand.received).toEqual([]);
    // Another registration on the same device is unaffected.
    const other = await pushed(relaying, { to: relaying.endpoint('BBBBBBBBBBBBBBBBBBBBBB') });
    expect((await relaying.ask(other)).status).toBe(201);
  });

  test('ends ten a minute from one network, and asking again for one ended costs none of them', async () => {
    const relaying = await relayWithKey();
    for (let i = 0; i < 12; i++) expect((await revoke(relaying, REGISTRATION)).status).toBe(204);
    for (const id of ids(9, 'four')) expect((await revoke(relaying, id)).status).toBe(204);
    const [late] = ids(1, 'late');
    const refused = await revoke(relaying, late!);
    expect([refused.status, refused.headers.get('retry-after')]).toEqual([429, '60']);
    expect(relaying.stored.revoked.has(late!)).toBe(false);

    // An IPv6 network is its /64, whichever of its addresses asks.
    const six = ids(11, 'six');
    for (const [i, id] of six.slice(0, 10).entries()) {
      expect((await revoke(relaying, id, `2001:db8:1:2::${i + 1}`)).status).toBe(204);
    }
    expect((await revoke(relaying, six[10]!, '2001:db8:1:2:ffff::1')).status).toBe(429);
    expect((await revoke(relaying, late!, '198.51.100.1')).status).toBe(204);
  });
});

describe('the app’s sign-in', () => {
  const association = 'https://app.trl.mx/.well-known/apple-app-site-association';

  test('returns to a host that serves Apple the association naming the app', async () => {
    const relaying = await relayWithKey({ APP_TEAM_ID: 'RHFNBL7EG4' });
    const answer = await relaying.ask(new Request(association));
    expect([answer.status, answer.headers.get('content-type')]).toEqual([200, 'application/json']);
    expect(await answer.text()).toBe('{"webcredentials":{"apps":["RHFNBL7EG4.mx.trl.TrailMix"]}}');

    for (const unset of [{}, { APP_TEAM_ID: 'RHFNBL7EG4', APNS_TOPIC: undefined }]) {
      const without = await relayWithKey(unset);
      expect((await without.ask(new Request(association))).status).toBe(404);
    }
  });

  test('a return the app missed says where signing in finishes, and is never kept', async () => {
    const relaying = await relayWithKey({ APP_TEAM_ID: 'RHFNBL7EG4' });
    const answer = await relaying.ask(
      new Request('https://app.trl.mx/oauth/callback?code=a-code&state=a-state'),
    );
    expect([answer.status, answer.headers.get('cache-control')]).toEqual([404, 'no-store']);
    expect(await answer.text()).toContain('finishes in the Trail Mix app');
  });
});

test('anything else is not found', async () => {
  const relaying = await relayWithKey();
  const notFound = [
    new Request(relaying.endpoint()),
    new Request(
      `https://push.trl.mx/push/staging/${DEVICE}/${relaying.deployment.key.publicKey}/${REGISTRATION}`,
      {
        method: 'POST',
      },
    ),
    new Request(`https://push.trl.mx/registrations/${REGISTRATION}`),
    new Request('https://push.trl.mx/'),
  ];
  for (const request of notFound) expect((await relaying.ask(request)).status).toBe(404);
  // A key that isn't a point on P-256 can never verify, so the Mailroom forgets the endpoint.
  const offCurve = `https://push.trl.mx/push/sandbox/${DEVICE}/B${'A'.repeat(86)}/${REGISTRATION}`;
  expect((await relaying.ask(new Request(offCurve, { method: 'POST' }))).status).toBe(404);
});
