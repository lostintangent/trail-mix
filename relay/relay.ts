import { importPKCS8, jwtVerify, SignJWT } from 'jose';
import { networkOf } from '../src/shared/network.ts';

/**
 * The publisher's push relay: a Web Push service (RFC 8030) for the Trail Mix iPhone app, which
 * hands each push to Apple's push service still sealed for the device (RFC 8291). Only the app's
 * notification extension can open it, so the relay, like a browser's push service, reads nothing
 * of a member's mail. It keeps Apple's key and the registrations the app ended, and nothing more.
 * It also serves the association that lets the app's Access sign-in return to its own host.
 *
 * The app builds its endpoint itself, and a deployment pushes to it as to any browser's push
 * service, signed with its push key (VAPID, RFC 8292), which has to be the key the endpoint names.
 * So only the deployment a device registered with can push to it.
 */

/**
 * The relay's settings and bindings. Apple's key and its ids stay unset until the publisher has
 * them, and the relay says it can't deliver meanwhile.
 */
export type Relay = {
  VERSION?: string;
  /** The app's bundle id, which Apple delivers for. */
  APNS_TOPIC?: string;
  /** The Team ID that signs the app, which its sign-in association names. */
  APP_TEAM_ID?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  /** Apple's key for its push service: the P-256 key in PKCS #8 PEM, the `.p8` Apple gives. */
  APNS_KEY?: string;
  /** The registrations the app ended, each kept for good under its id. */
  REVOKED: KVNamespace;
  /** How many registrations one network may end a minute. */
  REVOKES: RateLimit;
};

/**
 * An endpoint: `/push/<Apple's environment>/<device token, hex>/<push key>/<registration id>`,
 * the push key a P-256 point and the registration id 16 bytes, both base64url.
 */
const ENDPOINT = /^\/push\/(production|sandbox)\/([0-9a-fA-F]{64,200})\/([\w-]{87})\/([\w-]{22})$/;
const REGISTRATION = /^\/registrations\/([\w-]{22})$/;
/** Where Apple's CDN reads which apps a host lets sign in through it. */
const ASSOCIATION = '/.well-known/apple-app-site-association';
/** Where the app's Access sign-in returns, which the app takes before anything loads. */
const SIGN_IN_RETURN = '/oauth/callback';

const APPLE = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
};

/** The most JSON Apple takes for a notification. */
const MOST_PAYLOAD_BYTES = 4_096;
/** The longest a push may wait for its device. */
const MOST_TTL_S = 30 * 24 * 60 * 60;
/** How far ahead a deployment may date its VAPID token's expiry (RFC 8292). */
const MOST_VAPID_S = 24 * 60 * 60;
/**
 * How long a provider token serves. Apple wants one at least hourly and none within 20 minutes of
 * the last, so each is dated to the start of its half hour, and every isolate's says the same.
 */
const TOKEN_S = 30 * 60;
/** Apple's reasons, with a 400, for a device token that will never take a push for this app. */
const ENDED = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic']);

export default {
  fetch: (request, env) => relay(request, env),
} satisfies ExportedHandler<Relay>;

/** How the relay reaches Apple: `fetch`, but a stand-in for Apple in a test. */
type Apple = (url: string, init: RequestInit) => Promise<Response>;

/** Answers one request, reaching Apple through `apple`. */
export async function relay(request: Request, env: Relay, apple: Apple = fetch): Promise<Response> {
  const { pathname } = new URL(request.url);
  const endpoint = ENDPOINT.exec(pathname);
  if (endpoint && request.method === 'POST') return push(request, env, endpoint, apple);
  const registration = REGISTRATION.exec(pathname);
  if (registration?.[1] && request.method === 'DELETE') {
    return revoke(request, env, registration[1]);
  }
  if (pathname === ASSOCIATION && request.method === 'GET') return association(env);
  if (pathname === SIGN_IN_RETURN) {
    // The query string holds the sign-in's code, which the Worker's logs leave out.
    return said(404, 'Signing in finishes in the Trail Mix app. Go back to it and sign in again.', {
      'cache-control': 'no-store',
    });
  }
  if (pathname === '/health' && request.method === 'GET') {
    const delivers = (await signerOf(env)) !== undefined;
    return Response.json(
      { version: env.VERSION ?? 'development', delivers },
      { headers: { 'cache-control': 'no-store' } },
    );
  }
  return said(404, 'There’s nothing here.');
}

/**
 * The app's association, which lets its sign-in return to this host as `.https(host:path:)` asks:
 * none until the relay knows the Team ID that signs the app.
 */
function association({ APP_TEAM_ID: team, APNS_TOPIC: bundle }: Relay): Response {
  if (!team || !bundle) return said(404, 'There’s nothing here.');
  return Response.json(
    { webcredentials: { apps: [`${team}.${bundle}`] } },
    { headers: { 'content-type': 'application/json' } },
  );
}

/**
 * Hands one push to Apple, once the deployment's signature, the push's headers and its size check
 * out and the app hasn't ended its registration. Apple's answer maps back to Web Push's, so a
 * deployment forgets a device Apple has let go of as it forgets a browser's.
 */
async function push(
  request: Request,
  env: Relay,
  [, environment, device, encodedKey, id]: RegExpExecArray,
  apple: Apple,
): Promise<Response> {
  const pushKey = await pushKeyOf(encodedKey!);
  if (!pushKey) return said(404, 'This endpoint’s push key isn’t a P-256 point.');
  const origin = new URL(request.url).origin;
  if (!(await isSigned(request.headers.get('authorization'), encodedKey!, pushKey, origin))) {
    return said(403, 'A push needs a VAPID token signed by the push key its endpoint names.');
  }
  const ttl = request.headers.get('ttl');
  if (!ttl || !/^\d+$/.test(ttl)) return said(400, 'A push needs a TTL in seconds.');
  const topic = request.headers.get('topic');
  if (topic !== null && !/^[\w-]{1,32}$/.test(topic)) {
    return said(400, 'A Topic is at most 32 base64url characters.');
  }
  const urgency = request.headers.get('urgency') ?? 'normal';
  if (!['very-low', 'low', 'normal', 'high'].includes(urgency)) {
    return said(400, 'Urgency is very-low, low, normal or high.');
  }
  if (request.headers.get('content-encoding')?.toLowerCase() !== 'aes128gcm') {
    return said(415, 'A push is sealed with aes128gcm.');
  }
  const body = await bodyOf(request, MOST_PAYLOAD_BYTES);
  if (!body) return said(413, 'A push this long doesn’t fit Apple’s 4 KB.');
  if (body.byteLength === 0) return said(400, 'A push has a body.');
  const payload = JSON.stringify({
    aps: { alert: { title: 'New mail' }, 'mutable-content': 1 },
    p: body.toBase64(),
    r: id,
  });
  if (new TextEncoder().encode(payload).byteLength > MOST_PAYLOAD_BYTES) {
    return said(413, 'A push this long doesn’t fit Apple’s 4 KB.');
  }
  if ((await env.REVOKED.get(id!)) !== null) return said(410, 'This registration has ended.');
  const signer = await signerOf(env);
  if (!signer) return said(503, 'This relay can’t deliver yet: it has no key for Apple.');

  const kept = Math.min(Number(ttl), MOST_TTL_S);
  const headers: Record<string, string> = {
    authorization: `bearer ${await tokenOf(signer)}`,
    'apns-push-type': 'alert',
    'apns-topic': signer.topic,
    'apns-expiration': kept === 0 ? '0' : String(Math.floor(Date.now() / 1000) + kept),
    'apns-priority': urgency === 'low' || urgency === 'very-low' ? '5' : '10',
    'content-type': 'application/json',
  };
  // Topic names a conversation within one registration, so two on one device never collapse.
  if (topic) headers['apns-collapse-id'] = await sha256(`${id} ${topic}`);
  let answer: Response;
  try {
    answer = await apple(`${APPLE[environment as keyof typeof APPLE]}/3/device/${device}`, {
      method: 'POST',
      headers,
      body: payload,
      redirect: 'manual',
    });
  } catch {
    return said(502, 'Apple couldn’t be reached.');
  }
  if (answer.status === 200)
    return new Response(null, { status: 201, headers: { ttl: `${kept}` } });
  const reason = await reasonOf(answer);
  if (answer.status === 410 || (answer.status === 400 && ENDED.has(reason))) {
    return said(410, `Apple has let this device token go: ${reason}.`);
  }
  if (answer.status === 413) return said(413, 'Apple found this push too long.');
  console.error(`Apple answered ${answer.status} ${reason}.`);
  return said(502, `Apple answered ${answer.status} ${reason}.`);
}

/**
 * Ends a registration for good, so each push for it after this gets 410 and its deployment forgets
 * the device. Its id is the only credential, and one network may end 10 a minute. Ending one again
 * only reads, so a revoke whose answer was lost can be asked again however often.
 */
async function revoke(request: Request, env: Relay, id: string): Promise<Response> {
  if ((await env.REVOKED.get(id)) !== null) return new Response(null, { status: 204 });
  const network = networkOf(request.headers.get('cf-connecting-ip') ?? '');
  if (!(await env.REVOKES.limit({ key: network })).success) {
    return said(429, 'This network has ended many registrations this minute.', {
      'retry-after': '60',
    });
  }
  await env.REVOKED.put(id, '');
  return new Response(null, { status: 204 });
}

/** The push key an endpoint names, ready to check signatures, unless it isn't a P-256 point. */
async function pushKeyOf(encoded: string): Promise<CryptoKey | undefined> {
  try {
    const point = Uint8Array.fromBase64(encoded, { alphabet: 'base64url' });
    const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
    return await crypto.subtle.importKey('raw', point, algorithm, false, ['verify']);
  } catch {
    return undefined;
  }
}

/**
 * Whether a VAPID `Authorization` (RFC 8292) is signed by the endpoint's push key and made for this
 * relay: its `k` is that key, its token is ES256 signed by it, its audience is the relay's origin,
 * and it expires within the next day.
 */
async function isSigned(
  authorization: string | null,
  encodedKey: string,
  key: CryptoKey,
  origin: string,
): Promise<boolean> {
  const [, parameters = ''] = /^vapid\s+(.*)$/i.exec(authorization ?? '') ?? [];
  const named = new Map(
    parameters.split(',').map((each) => {
      const [name = '', value = ''] = each.trim().split('=');
      return [name.toLowerCase(), value];
    }),
  );
  if (named.get('k') !== encodedKey) return false;
  try {
    const { payload } = await jwtVerify(named.get('t') ?? '', key, {
      audience: origin,
      requiredClaims: ['exp'],
    });
    return payload.exp! <= Date.now() / 1000 + MOST_VAPID_S;
  } catch {
    return false;
  }
}

/**
 * A request's body, read only as far as `most` bytes, or nothing once it runs past them. A push
 * needn't say its length, so a chunked one could otherwise stream on without end.
 */
async function bodyOf(request: Request, most: number): Promise<Uint8Array | undefined> {
  const bytes = new Uint8Array(most);
  let length = 0;
  const reader = request.body?.getReader();
  for (;;) {
    const read = await reader?.read();
    if (!read || read.done) return bytes.subarray(0, length);
    const chunk = new Uint8Array(read.value);
    if (length + chunk.byteLength > most) {
      await reader?.cancel();
      return undefined;
    }
    bytes.set(chunk, length);
    length += chunk.byteLength;
  }
}

/** What signs this relay's provider tokens: Apple's key, imported once, with its ids and topic. */
type Signer = { pem: string; keyId: string; teamId: string; topic: string; key: CryptoKey };
let signer: Signer | undefined;
/** The provider token this isolate signed last, which serves until its half hour ends. */
let token: { jwt: string; iat: number; by: Signer } | undefined;

/** The relay's signer, once every setting Apple needs is there and its key reads as P-256. */
async function signerOf(env: Relay): Promise<Signer | undefined> {
  const { APNS_KEY: pem, APNS_KEY_ID: keyId, APNS_TEAM_ID: teamId, APNS_TOPIC: topic } = env;
  if (!pem || !keyId || !teamId || !topic) return undefined;
  const held = signer;
  if (held?.pem === pem && held.keyId === keyId && held.teamId === teamId && held.topic === topic) {
    return held;
  }
  try {
    const key = await importPKCS8(pem.trim(), 'ES256');
    return (signer = { pem, keyId, teamId, topic, key });
  } catch {
    return undefined;
  }
}

/** A provider token for Apple: an ES256 JWT naming the key and the team (RFC 7519). */
async function tokenOf(by: Signer): Promise<string> {
  const iat = Math.floor(Date.now() / 1000 / TOKEN_S) * TOKEN_S;
  if (token?.by === by && token.iat === iat) return token.jwt;
  const jwt = await new SignJWT()
    .setProtectedHeader({ alg: 'ES256', kid: by.keyId })
    .setIssuer(by.teamId)
    .setIssuedAt(iat)
    .sign(by.key);
  token = { jwt, iat, by };
  return jwt;
}

/** The reason Apple gives for refusing a push, from its JSON. */
async function reasonOf(answer: Response): Promise<string> {
  try {
    const { reason } = await answer.json<{ reason?: unknown }>();
    return typeof reason === 'string' ? reason : 'with no reason';
  } catch {
    return 'with no reason';
  }
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return new Uint8Array(digest).toBase64({ alphabet: 'base64url', omitPadding: true });
}

function said(status: number, words: string, headers: Record<string, string> = {}): Response {
  return new Response(words, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...headers },
  });
}
