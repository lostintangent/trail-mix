import {
  ask,
  askCommand,
  isCloudflareFailure,
  type Asking,
} from '../../features/mailroom/client/ask.ts';
import {
  COMMANDS,
  QUERIES,
  isOneOf,
  receivedCall,
} from '../../features/mailroom/client/contract.ts';

/**
 * `POST /api/<call>` asks the signed-in member's Mailroom one query or command, named in the path,
 * as the browser and the iPhone app both ask, with the call's arguments in order as a JSON array.
 * A command that carries files goes as form data instead, its arguments in an `args` part and each
 * file in a `file<n>` part, which they name by `{ "$file": n }`. Every call is a POST, a query
 * too, so nothing it asks lands in a URL a log keeps, and no cache keeps an answer.
 *
 * The status alone says how a call went. 200 carries its answer as JSON, `null` for none. 409
 * carries the Mailroom's reason for refusing it, and 400 why the call couldn't be read, as plain
 * text, and asking again changes neither. 503 says Cloudflare failed it, which leaves open whether
 * it ran.
 */
export async function api(
  request: Request,
  { name, isQuery }: ApiCall,
  asking: Asking,
): Promise<Response> {
  if (request.method !== 'POST') return plain('A call is a POST.', 405, { Allow: 'POST' });
  let answering: Promise<unknown>;
  try {
    answering = isQuery
      ? ask(asking, await receivedCall(QUERIES, name, request))
      : askCommand(asking, await receivedCall(COMMANDS, name, request));
  } catch (error) {
    return plain(reasonOf(error), 400);
  }
  try {
    const answer = await answering;
    return Response.json(answer ?? null, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return plain(reasonOf(error), isCloudflareFailure(error) ? 503 : 409);
  }
}

/** What a path under `/api/` calls: its name, and whether that names a query. */
type ApiCall = { name: string; isQuery: boolean };

/** The call a path names, or null for a path outside `/api/`. */
export function readApiPath(pathname: string): ApiCall | null {
  if (!pathname.startsWith('/api/')) return null;
  const name = pathname.slice('/api/'.length);
  return { name, isQuery: isOneOf(QUERIES, name) };
}

const plain = (text: string, status: number, headers: Record<string, string> = {}) =>
  new Response(text, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
