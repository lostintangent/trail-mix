import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { isLoopback } from '../shared/public-host.ts';

/**
 * The sign-in seam: how the Worker proves who sent a request. It is the only module that knows
 * how sign-in works, so a passkey sign-in could replace Cloudflare Access here and nowhere else.
 * A deployment signs in members through Cloudflare Access, or the one development member on a
 * developer's machine.
 */

/** What a deployment's configuration says about sign-in. */
export type SignInConfig = Pick<Cloudflare.Env, 'ACCESS_TEAM_DOMAIN' | 'ACCESS_AUD' | 'DEV_MEMBER'>;

/**
 * Proves who sent a request, by their verified email address, or answers it in their place, saying
 * why nobody could be named.
 */
type SignIn = (request: Request) => Promise<string | Response>;

/**
 * How this deployment signs a request in: through Cloudflare Access once it is configured, as the
 * development member on localhost, or not at all, which keeps the deployment closed. Tests hand in
 * the keys Access signs with, which production fetches from the team domain.
 */
export function signInFor(config: SignInConfig, keys?: JWTVerifyGetKey): SignIn | undefined {
  const access = accessOf(config);
  if (access)
    return accessSignIn(access.team, access.audience, keys ?? certificatesOf(access.team));
  return config.DEV_MEMBER ? developmentSignIn(config.DEV_MEMBER) : undefined;
}

/**
 * The Access application a deployment names, once it names one in full. The team domain is taken
 * however it was pasted: Cloudflare's own dialogs show it as an address,
 * `https://example.cloudflareaccess.com/`, and the setup steps name only the domain.
 */
function accessOf(config: SignInConfig): { team: string; audience: string } | undefined {
  const team = config.ACCESS_TEAM_DOMAIN?.trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  const audience = config.ACCESS_AUD?.trim();
  return team && audience ? { team, audience } : undefined;
}

/** Why Access named nobody: a request it didn't sign, or one for another application. */
const notSignedIn = () => new Response('Sign in through Cloudflare Access.', { status: 401 });

/**
 * Access checks the person at its edge and hands the Worker a token it signed that names them, the
 * same whether a browser came with Access's cookie or the iPhone app with its bearer token. Only a
 * token Access signed for this application, still in date, names anyone. Every other header a
 * device sends is its own say-so, so none of them is read.
 */
function accessSignIn(team: string, audience: string, keys: JWTVerifyGetKey): SignIn {
  return async (request) => {
    const token = request.headers.get('Cf-Access-Jwt-Assertion');
    if (!token) return notSignedIn();
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: `https://${team}`,
        audience,
        algorithms: ['RS256'],
      });
      return typeof payload.email === 'string' ? memberOf(payload.email) : notSignedIn();
    } catch {
      return notSignedIn();
    }
  };
}

/**
 * On a developer's machine there is one member, and only for requests addressed to localhost. The
 * address comes from the Host header, which any client sets, so this holds only while the dev
 * server listens on loopback alone, as it does unless started with `--host`. Workerd can't help:
 * it sees every request arrive from Vite, as 127.0.0.1, whoever sent it.
 */
function developmentSignIn(developer: string): SignIn {
  return (request) =>
    Promise.resolve(
      isLoopback(new URL(request.url).hostname) ? memberOf(developer) : notSignedIn(),
    );
}

/**
 * One person, one Mailroom, however their address is capitalized. Only A to Z fold, since
 * `toLowerCase` would also fold other scripts onto ASCII, such as the Kelvin sign onto `k`.
 */
const memberOf = (email: string) =>
  email.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** Access's signing keys, fetched from the team domain and kept while the isolate lives. */
const certificates = new Map<string, JWTVerifyGetKey>();
function certificatesOf(team: string): JWTVerifyGetKey {
  const kept = certificates.get(team);
  if (kept) return kept;
  const keys = createRemoteJWKSet(new URL(`https://${team}/cdn-cgi/access/certs`));
  certificates.set(team, keys);
  return keys;
}

/** Until the operator configures sign-in, the deployment serves this page and nothing else. */
export function setupPage(url: URL): Response {
  const next = isLoopback(url.hostname)
    ? '<p>To sign in while developing, copy <code>dev.vars.example</code> to <code>.dev.vars</code> and restart.</p>'
    : `<ol>
<li>In Cloudflare Zero Trust, add a self-hosted Access application for <code>${escapeHtml(url.hostname)}</code> that lets your email address in with a one-time PIN.</li>
<li>In this Worker's settings, under Variables and Secrets, add <code>ACCESS_TEAM_DOMAIN</code>, your team domain, and <code>ACCESS_AUD</code>, the application's Audience (AUD) tag. Then reload this page.</li>
</ol>
<p><a href="${SETUP_STEPS}">Trail Mix's README</a> walks through both, step by step.</p>`;
  return workerPage(
    'Trail Mix isn’t set up yet',
    `<p>It stays closed until it can check who is signing in.</p>\n${next}`,
    503,
  );
}

/** Where the setup page sends an operator: the README's steps for signing in with Access. */
const SETUP_STEPS = 'https://github.com/lostintangent/trail-mix#2-sign-in-with-cloudflare-access';

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** A page the Worker answers with itself, rather than the app: its title, then its body. */
function workerPage(title: string, body: string, status: number): Response {
  const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<body style="font-family: system-ui; max-width: 36rem; margin: 4rem auto; padding: 0 1rem">
<h1>${title}</h1>
${body}
</body>
</html>`;
  return new Response(page, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
