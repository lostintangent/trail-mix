import { isPublicHttps, namesThisMachine } from '../../../shared/public-host.ts';
import type { AccountId, MessageRef } from '../../mail/core/index.ts';
import type { DemoServer } from '../../providers/index.ts';
import type { Unsubscribed } from '../client/contract.ts';

/** What carries a POST: the internet, or the demo's list servers, which stand in for it. */
type Post = (url: URL, init: RequestInit) => Promise<Response>;

/**
 * Leaving the list a message came from, by the one-click offer its body names, read again from the
 * message itself, then posted as `unsubscribeAt` says. The demo's list servers answer it without
 * the network, since nothing in the demo is real.
 */
export function oneClick(ports: {
  /** The address a message's one-click offer names, as the Body cache reads it from its bytes. */
  oneClickOf: (ref: MessageRef) => Promise<string | undefined>;
  /** The demo's list servers, for a demo account alone. */
  demoLists: (account: AccountId) => Promise<DemoServer | undefined>;
  /** A test's stand-in for the senders' servers, honored only when it names this machine. */
  standIn: string | undefined;
}) {
  return {
    async unsubscribe(message: MessageRef): Promise<Unsubscribed> {
      const address = await ports.oneClickOf(message);
      if (!address) {
        return { taken: false, reason: 'This message doesn’t offer to unsubscribe in one click.' };
      }
      const lists = await ports.demoLists(message.account);
      if (lists) return unsubscribeAt(address, (url) => lists.unsubscribe(url.href));
      const { standIn } = ports;
      return unsubscribeAt(
        address,
        fetch,
        standIn && namesThisMachine(standIn) ? standIn : undefined,
      );
    },
  };
}

/**
 * One-click unsubscribe (RFC 8058) as the Mailroom carries it out: one POST of
 * `List-Unsubscribe=One-Click`, as a form, to the HTTPS address a message's offer names, on a
 * public host, or at a test's stand-in on this machine. It carries no cookie, credential or
 * anything else that names the member, and follows no redirect, so it reaches that address alone.
 * An answer of 2xx means the sender took it. Anything else, a redirect included, says why not.
 */
export async function unsubscribeAt(
  address: string,
  post: Post,
  standIn?: string,
): Promise<Unsubscribed> {
  const url = new URL(address);
  const isStandIn = standIn !== undefined && url.origin === new URL(standIn).origin;
  if (!isPublicHttps(url, isStandIn)) {
    return { taken: false, reason: `Trail Mix unsubscribes only at public hosts over HTTPS.` };
  }
  let response: Response;
  try {
    response = await post(url, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': USER_AGENT },
      body: 'List-Unsubscribe=One-Click',
      signal: AbortSignal.timeout(POST_MS),
    });
  } catch {
    return { taken: false, reason: `Trail Mix couldn’t reach ${url.host}.` };
  }
  await response.body?.cancel();
  if (response.ok) return { taken: true };
  if (response.status >= 300 && response.status < 400) {
    return {
      taken: false,
      reason: `${url.host} answered with a redirect, which a one-click unsubscribe doesn’t follow.`,
    };
  }
  const status = `${response.status} ${response.statusText}`.trim();
  return { taken: false, reason: `${url.host} answered ${status}.` };
}

/** How long a sender's server has to answer. */
const POST_MS = 10_000;

/** Who the Mailroom says it is, so a sender can tell why it posts. */
const USER_AGENT = 'TrailMix (one-click unsubscribe; +https://github.com/lostintangent/trail-mix)';
