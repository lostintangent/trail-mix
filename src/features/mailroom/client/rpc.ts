import { isRefusal, saysLapsed } from './failed.ts';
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
 * A call that failed, with the status of the Worker's answer if one came, whether that answer
 * refused it, so that asking again would only be refused again, and whether it said the member's
 * sign-in has lapsed, which asking again changes once they sign in again.
 */
export type Unanswered = Error & { status?: number; isRefused?: boolean; isLapsed?: true };

/** Asks a call, noting on the error a failed one brings what answer came back for it. */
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
      // A redirect the browser didn't follow is opaque, and has no status.
      if (!response.ok && response.type !== 'opaqueredirect') {
        Object.assign(error, { status: response.status });
      }
      if (saysLapsed(response)) Object.assign(error, { isLapsed: true });
      Object.assign(error, { isRefused: isRefusal(response, error) });
    }
    noteAnswer(error);
    throw error;
  }
}
