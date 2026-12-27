import { noteAnswer } from './lapse.ts';
import { COMMANDS, QUERIES, sendable, type Commands, type Queries } from './contract.ts';

/**
 * The browser's Mailroom: every query and command, typed as the contract has them, each asked as
 * `POST /api/<call>`, as the iPhone app asks it. Only an answer the Worker sent as ok is the
 * call's, so nothing else, such as Access's answer to a lapsed sign-in, passes for one. Nothing on
 * `/api` redirects but Access, so a redirect isn't followed, and says the sign-in has lapsed. Each
 * call notes what it came to, so the page knows while the sign-in has lapsed.
 */
export const mailroom = Object.fromEntries(
  [...QUERIES, ...COMMANDS].map((name) => [name, (...args: unknown[]) => asked(name, args)]),
) as unknown as Queries & Commands;

/**
 * A call that failed, marked with what came back for it, if anything did. `status` is the Worker's
 * answer's. `isLapsed` says Access answered that the member's sign-in has lapsed, with a 401 that
 * asks for a bearer token where Managed OAuth is on, or otherwise with a redirect to its sign-in
 * page, which has no status. Asking again changes that once they sign in again. `isRefused` says
 * `/api` refused the call in plain text, so asking again would only be refused again: the
 * Mailroom with 409, or the Worker with 400 for a call it couldn't read, 403 for one from another
 * origin or 401 for no sign-in at all. Nothing else says whether the call ran: no answer, one whose
 * body never came whole, a platform's error page, or the Worker's 503, which it answers when
 * Cloudflare failed the call in a way that may pass. A 429 asks to be asked again later, as a
 * rate-limiting rule an operator sets in front of the Worker answers.
 */
export type Unanswered = Error & { status?: number; isRefused?: boolean; isLapsed?: true };

/** Asks a call, marking the error a failed one brings with what answer came back for it. */
async function asked(name: string, args: readonly unknown[]): Promise<unknown> {
  const body = sendable(args);
  let response: Response | undefined;
  try {
    response = await fetch(`/api/${name}`, {
      method: 'POST',
      ...(typeof body === 'string' && { headers: { 'Content-Type': 'application/json' } }),
      body,
      redirect: 'manual',
    });
    // A call with nothing to answer answers null, since JSON has no undefined.
    if (response.ok) {
      const answer = ((await response.json()) as unknown) ?? undefined;
      noteAnswer();
      return answer;
    }
    throw new Error(await response.text());
  } catch (error) {
    if (error instanceof Error && response) {
      const isRedirect = response.type === 'opaqueredirect';
      const isLapsed =
        isRedirect ||
        (response.status === 401 &&
          /^Bearer\b/i.test(response.headers.get('WWW-Authenticate') ?? ''));
      Object.assign(error, {
        ...(!response.ok && !isRedirect && { status: response.status }),
        ...(isLapsed && { isLapsed }),
        // Reading a body that never came whole throws a TypeError or a SyntaxError instead.
        isRefused:
          !isLapsed &&
          response.status < 500 &&
          response.status !== 429 &&
          Object.getPrototypeOf(error) === Error.prototype,
      });
    }
    noteAnswer(error);
    throw error;
  }
}
