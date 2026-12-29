import { pushOf } from '../src/features/notifications/core/push.ts';
import { deliver, type PushKey } from '../src/features/notifications/server/webPush.ts';

/**
 * Checks a deployed relay end to end, with the Mailroom's own code for pushing, as the deploy does
 * before the relay keeps serving: `bun relay/check.ts https://push.trl.mx`.
 *
 * A registration it is told to end answers the next push with 410, which shows that it takes a
 * deployment's signature on its own address and keeps what it is told. Once it holds Apple's key,
 * a push to a device token Apple never issued gets Apple's BadDeviceToken from each environment,
 * which Apple says only once it has taken the relay's provider token and topic. No device hears of
 * any of it. Until then, a push says plainly that the relay can't deliver yet. An environment that
 * gives Apple's key or its ids, as the deploy's does, expects the relay to deliver, and one that
 * names the app's host, its Team ID and bundle id expects that host to serve the app's association.
 */

const URL_SAFE = { alphabet: 'base64url', omitPadding: true } as const;
const NOBODY = '0'.repeat(64);

const relay = process.argv[2]?.replace(/\/$/, '');
if (!relay?.startsWith('https://')) {
  console.error('Name the relay to check, such as `bun relay/check.ts https://push.trl.mx`.');
  process.exit(1);
}
// Cloudflare may challenge a request that names no client, as the deploy's own checks do.
const headers = { 'user-agent': process.env.USER_AGENT ?? 'trail-mix-relay-check' };

const { delivers } = await (
  await fetch(`${relay}/health`, { headers })
).json<{
  delivers: boolean;
}>();
expect(
  delivers || !['APNS_KEY', 'APNS_KEY_ID', 'APNS_TEAM_ID'].some((name) => process.env[name]),
  "The relay can't deliver with what it was given. APNS_KEY is the whole .p8 file Apple gave, " +
    'APNS_KEY_ID its 10-character Key ID, APNS_TEAM_ID the Team ID of the developer account, ' +
    "and APNS_TOPIC the app's bundle id.",
);
const deployment = await pushKey();

const ended = registration();
const revoked = await fetch(`${relay}/registrations/${ended}`, { method: 'DELETE', headers });
expect(revoked.status === 204, `Ending a registration answered ${revoked.status}, not 204.`);
// A revoke shows at once where it was written, and within a minute everywhere else.
let afterRevoke = await pushTo('sandbox', ended);
for (let tries = 0; afterRevoke.status !== 410 && tries < 12; tries++) {
  await Bun.sleep(5_000);
  afterRevoke = await pushTo('sandbox', ended);
}
expect(
  afterRevoke.text === 'This registration has ended.',
  `A push for an ended registration answered ${afterRevoke.status} ${afterRevoke.text}`,
);
console.log('A push for an ended registration gets 410, and Apple never hears of it.');

if (!delivers) {
  const waiting = await pushTo('sandbox', registration());
  expect(
    waiting.status === 503 && waiting.text.includes('can’t deliver yet'),
    `Without Apple's key, a push answered ${waiting.status} ${waiting.text}`,
  );
  console.log('The relay has no key for Apple yet, and says so to each push.');
} else {
  for (const environment of ['sandbox', 'production'] as const) {
    const { status, text } = await pushTo(environment, registration());
    expect(
      status === 410 && text.includes('BadDeviceToken'),
      `Apple's ${environment} environment answered ${status} ${text}`,
    );
    console.log(`Apple's ${environment} environment takes the relay's key and topic.`);
  }
}

const { APP_HOST: appHost, APP_TEAM_ID: team, APNS_TOPIC: bundle } = process.env;
if (appHost && team && bundle) {
  const association = `https://${appHost}/.well-known/apple-app-site-association`;
  const served = await fetch(association, { headers, redirect: 'manual' });
  const file = await served.text();
  expect(
    served.status === 200 &&
      served.headers.get('content-type') === 'application/json' &&
      file === JSON.stringify({ webcredentials: { apps: [`${team}.${bundle}`] } }),
    `${association} answered ${served.status} ${served.headers.get('content-type')} ${file}`,
  );
  console.log(`${appHost} serves Apple the association that lets ${team}.${bundle} sign in there.`);
}

/** Pushes one notice to a device token Apple never issued, and says how the relay answered. */
async function pushTo(environment: 'sandbox' | 'production', id: string) {
  const endpoint = `${relay}/push/${environment}/${NOBODY}/${deployment.publicKey}/${id}`;
  const notice = { title: 'Relay check', body: '', tag: 'check', navigate: '/' };
  let answer = { status: 0, text: 'no answer' };
  await deliver(
    { endpoint, keys: await deviceKeys() },
    pushOf(notice),
    deployment,
    async (request) => {
      request.headers.set('user-agent', headers['user-agent']);
      const response = await fetch(request);
      answer = { status: response.status, text: await response.clone().text() };
      return response;
    },
  );
  return answer;
}

/** A push key made for this check alone, as a deployment holds one. */
async function pushKey(): Promise<PushKey> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
  ])) as CryptoKeyPair;
  const point = new Uint8Array(
    (await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer,
  );
  const { d } = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey;
  return {
    publicKey: point.toBase64(URL_SAFE),
    privateKey: d!,
    subject: 'mailto:relay-check@trl.mx',
  };
}

/** The keys of a device made for one push, which nobody will open. */
async function deviceKeys() {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  const point = new Uint8Array(
    (await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer,
  );
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { p256dh: point.toBase64(URL_SAFE), auth: auth.toBase64(URL_SAFE) };
}

function registration(): string {
  return crypto.getRandomValues(new Uint8Array(16)).toBase64(URL_SAFE);
}

function expect(holds: boolean, otherwise: string): void {
  if (holds) return;
  console.error(otherwise);
  process.exit(1);
}
