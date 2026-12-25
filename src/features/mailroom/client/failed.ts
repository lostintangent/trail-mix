import { isLapsed, isUnreached } from '../../../shared/reasons.ts';

/**
 * What failed when a call to the Mailroom did, in a line a member can pass on: that the sign-in has
 * lapsed, the status the Worker answered with and its reason, which is the Mailroom's own when the
 * Mailroom failed, or that no answer came at all, as when the network is down. With no answer while
 * the browser says it's offline, that says why. Otherwise the browser's words are the only clue.
 */
export function whatFailed(
  error: unknown,
  isOffline = typeof navigator !== 'undefined' && navigator.onLine === false,
): string {
  if (isOffline && isUnreached(error)) return 'This device is offline.';
  if (isLapsed(error)) return 'The sign-in has lapsed.';
  const { status, message } = (error ?? {}) as { status?: unknown; message?: unknown };
  // An error page arrives whole as the message, so only its words are kept, and only the first.
  const words = typeof message === 'string' ? message.replace(/<[^>]*>/g, ' ') : '';
  const said = words.replace(/\s+/g, ' ').trim();
  const reason = said.length > REASON_LENGTH ? `${said.slice(0, REASON_LENGTH - 1)}…` : said;
  if (typeof status !== 'number') return reason ? `No answer came: ${reason}` : 'No answer came.';
  return reason ? `Trail Mix answered ${status}: ${reason}` : `Trail Mix answered ${status}.`;
}

const REASON_LENGTH = 160;

/**
 * Whether the answer that came back for a failed call refused it, so that asking again would only
 * be refused again. `/api` answers a refusal in plain text: the Mailroom's with 409, and the
 * Worker's with 400 for a call it couldn't read or 403 for one from another origin. Nothing else
 * says whether the call ran: no answer at all, one whose body never came whole, a platform's error
 * page, or the Worker's 503, which it answers when Cloudflare failed the call in a way that may
 * pass. A 429 asks to be asked again later, as the demo's limit on changes does, and a lapsed
 * sign-in once the member has signed in again.
 */
export function isRefusal(response: Answer | undefined, error: unknown): boolean {
  if (!response || response.status >= 500 || response.status === 429) return false;
  if (saysLapsed(response)) return false;
  // What the browser throws reading a body that never came whole is a TypeError or a SyntaxError.
  return error instanceof Error && Object.getPrototypeOf(error) === Error.prototype;
}

/**
 * Whether an answer says the member's sign-in has lapsed, as Cloudflare Access answers it: with a
 * 401 that asks for a bearer token where Managed OAuth is on, and otherwise with a redirect to its
 * sign-in page, which the call doesn't follow. The Worker's own 401, which says Access isn't in
 * front of it, asks for no token.
 */
export function saysLapsed(response: Answer): boolean {
  if (response.type === 'opaqueredirect') return true;
  return (
    response.status === 401 && /^Bearer\b/i.test(response.headers.get('WWW-Authenticate') ?? '')
  );
}

/** What a failed call's answer says of it. */
type Answer = Pick<Response, 'status' | 'headers' | 'type'>;
