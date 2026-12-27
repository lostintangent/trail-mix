import start from '@tanstack/react-start/server-entry';
import type { Mailroom, Timed } from '../features/mailroom/client/contract.ts';
import { readAvatarPath, readMessagePath } from '../features/mailroom/client/urls.ts';
import { setupPage, signInFor } from './access.ts';
import { api, readApiPath } from './routes/api.ts';
import { demoImages, proxyImage } from './routes/images.ts';
import { serveAvatar } from './routes/avatars.ts';
import { serveMessageBytes } from './routes/messages.ts';
import { updates } from './routes/updates.ts';

export { Mailroom } from '../features/mailroom/server/index.ts';

/** Whether this isolate has served a request yet. Its first one paid for starting it. */
let started = false;

/**
 * The Worker. Files from the build are served before it runs. Every other request passes the gate
 * below in order, and only a member's own pages, signed in, reach their Mailroom. The Mailroom is
 * named by the verified sign-in alone, and the app and the routes get the Mailroom, not the name.
 */
export default {
  async fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext): Promise<Response> {
    const received = Date.now();
    const begun = performance.now();
    const isFirst = !started;
    started = true;
    const url = new URL(request.url);
    if (url.pathname === '/health') return Response.json({ version: env.VERSION ?? 'development' });

    const signIn = signInFor(env);
    if (!signIn) return setupPage(url);
    if (!isFromTrailMix(request)) return new Response('Forbidden', { status: 403 });
    const member = await signIn(request);
    if (member instanceof Response) return member;
    // Each response says where its time went, so a member's browser can show it.
    const timing: Timed[] = [
      ...(isFirst ? [{ name: 'isolate', note: 'The Worker started for this request' }] : []),
      { name: 'access', ms: performance.now() - begun },
    ];
    const answer = (response: Response) =>
      finished(response, [...timing, { name: 'worker', ms: performance.now() - begun }]);

    // A new stub each time it's reached, since one that threw stays broken.
    const mailroom = () => env.MAILROOM.getByName(member);
    const called = readApiPath(url.pathname);
    if (called) {
      const asking = {
        // Workers' RPC types widen tuples, such as a body's headers, to arrays, though each
        // arrives as sent, so `/api` takes the stub as the contract says.
        mailroom: mailroom as unknown as () => Mailroom,
        timing,
        received,
        waitUntil: (work: Promise<unknown>) => ctx.waitUntil(work),
      };
      return answer(await api(request, called, asking));
    }
    if (url.pathname === '/updates') return answer(await updates(request, mailroom()));
    const message = readMessagePath(url.pathname);
    if (message) return answer(await serveMessageBytes(message, mailroom()));
    const avatar = readAvatarPath(url.pathname);
    if (avatar) return answer(await serveAvatar(avatar, mailroom()));
    if (url.pathname === '/images') {
      return answer(env.DEMO_MAILBOX ? demoImages(request) : await proxyImage(request));
    }
    return answer(await start.fetch(request));
  },
};

/**
 * A response as the Worker sends it, with a Server-Timing header of the parts of its time. On
 * Cloudflare a clock stands still while code runs, so each part counts waiting, such as on the
 * network or the Mailroom. A socket's upgrade goes as it is.
 */
function finished(response: Response, timing: readonly Timed[]): Response {
  if (response.status === 101) return response;
  const timed = new Response(response.body, response);
  timed.headers.set(
    'Server-Timing',
    timing
      .map(({ name, ms, note }) =>
        [
          name,
          ...(ms === undefined ? [] : [`dur=${Math.round(ms * 10) / 10}`]),
          ...(note === undefined ? [] : [`desc="${note.replace(/["\\]/g, '')}"`]),
        ].join(';'),
      )
      .join(', '),
  );
  return timed;
}

/**
 * Whether a request that changes something, or opens the hint socket, came from Trail Mix's own
 * pages. A browser attaches the member's sign-in to requests other sites start, too.
 */
function isFromTrailMix(request: Request): boolean {
  const isSocket = request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
  if ((request.method === 'GET' || request.method === 'HEAD') && !isSocket) return true;
  const site = request.headers.get('Sec-Fetch-Site');
  if (site !== null) return site === 'same-origin';
  return request.headers.get('Origin') === new URL(request.url).origin;
}
