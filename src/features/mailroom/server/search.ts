import {
  applySyncEvent,
  sameRef,
  type AccountId,
  type ConversationId,
  type ConversationSummary,
  type Envelope,
  type Message,
  type MessageRef,
  type SearchedList,
} from '../../mail/core/index.ts';
import type { MailProvider } from '../../providers/index.ts';
import type { Page, PageAt } from '../client/contract.ts';
import type { AccountBook } from './accounts.ts';
import type { EnvelopeIndex } from './envelope-index.ts';
import { matchedRow, pageAfter } from './lists.ts';
import { report } from './report.ts';

/**
 * Full-text search: what the mail servers found, as rows a list shows. It reads the index to place
 * each hit in its conversation and writes nothing to it, since the index learns of mail only
 * through sync. A hit outside the index is remembered with the rows, so that it opens like any
 * other until the next full-text search replaces it.
 */
type Found = {
  /** The search it answers: its text, and the list it was scoped to. */
  asked: string;
  /**
   * One per conversation, newest first by its newest hit and shown by that hit, as the index's own
   * search rows are.
   */
  rows: ConversationSummary[];
  /** The hits the index doesn't hold, each in the conversation it would join. */
  outside: Message[];
};

/** How many hits a full-text search keeps, the newest across every folder. */
export const FOUND_LIMIT = 200;

/**
 * The member's last full-text search, asked of every folder of every account's server, or only of
 * the folders of the list it is scoped to. Only memory holds it, so a restart forgets it, and a hit
 * it found outside the index opens until the next.
 */
export function fullTextSearch(ports: {
  book: Pick<AccountBook, 'all'>;
  store: EnvelopeIndex;
  provider: (account: AccountId) => Promise<MailProvider>;
}) {
  const { store } = ports;
  let found: Found | undefined;

  /**
   * Asks the servers for what the search scoped to `within` may list, and keeps what they found
   * apart from the index: each folder of the list's, or of every account, and of Flagged, only the
   * flagged mail of each.
   */
  const searchServers = async (text: string, within: SearchedList | undefined, asked: string) => {
    const only = within?.in === 'flagged' ? { flagged: true } : undefined;
    const hits = await Promise.all(
      ports.book.all().map(async ({ id }) => {
        const each: Envelope[] = [];
        const paths = pathsOf(id, within);
        if (paths.length === 0) return each;
        try {
          const provider = await ports.provider(id);
          for (const path of paths) {
            // A folder the server won't search leaves out its hits, and the rest still count.
            each.push(
              ...(await provider.search(path, text, only).catch((error: unknown) => {
                report(error);
                return [];
              })),
            );
          }
        } catch (error) {
          report(error);
        }
        return each;
      }),
    );
    return foundOf(asked, hits.flat(), store);
  };

  /** The paths of an account's folders that a search scoped to `within` asks its server. */
  const pathsOf = (account: AccountId, within: SearchedList | undefined): string[] =>
    store.folders(account).flatMap(({ path, role }) => {
      if (within?.in === 'folder') {
        return within.folder.account === account && within.folder.path === path ? [path] : [];
      }
      return within?.in !== 'inbox' || role === 'inbox' ? [path] : [];
    });

  return {
    /**
     * A page of what the servers found for `text`, within the list it names, if it names one. The
     * first page asks them again. Pages further down, and a page around a result, read what that
     * one found, if it was the same search.
     */
    async page(
      { text, within }: { text: string; within?: SearchedList },
      at: PageAt,
    ): Promise<Page> {
      const asked = JSON.stringify([text, within ?? null]);
      if (at === 0 || found?.asked !== asked) found = await searchServers(text, within, asked);
      return pageAfter(found.rows, at);
    },

    /** A conversation as it opens, with any hit of the last search outside the index in it. */
    conversation: (id: ConversationId): Message[] => opened(id, store, found?.outside ?? []),

    /** A message the index holds, or the last full-text search found. */
    known: (ref: MessageRef): Message | undefined =>
      store.reads.message(ref) ?? found?.outside.find((hit) => sameRef(hit, ref)),

    /** Forgets the last search, as removing an account or erasing does. */
    forget() {
      found = undefined;
    },
  };
}

export function foundOf(
  asked: string,
  hits: readonly Envelope[],
  store: Pick<EnvelopeIndex, 'reads' | 'conversation' | 'summaryOf'>,
): Found {
  const newest = [...hits]
    .sort((a, b) => b.date.localeCompare(a.date) || b.uid - a.uid)
    .slice(0, FOUND_LIMIT);
  const outside: Message[] = [];
  // Each conversation's newest hit, since the hits are newest first.
  const shownBy = new Map<ConversationId, Envelope>();
  for (const hit of newest) {
    const held = store.reads.message(hit);
    if (held) {
      if (!shownBy.has(held.conversation)) shownBy.set(held.conversation, hit);
      continue;
    }
    // The conversation the hit would join, worked out as the fold would and then set aside.
    const change = applySyncEvent(store.reads, { type: 'message', envelope: hit });
    const placed = change.put.find((message) => sameRef(message, hit));
    if (!placed) continue;
    outside.push(placed);
    if (!shownBy.has(placed.conversation)) shownBy.set(placed.conversation, hit);
  }
  const rows = [...shownBy]
    .flatMap(([id, hit]) => {
      const summary = store.summaryOf(id, opened(id, store, outside));
      return summary ? [matchedRow(summary, hit)] : [];
    })
    .sort((a, b) => b.date.localeCompare(a.date) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return { asked, rows, outside };
}

/** A conversation as it opens: what the index holds of it, and any hit outside the index in it. */
export function opened(
  id: ConversationId,
  store: Pick<EnvelopeIndex, 'conversation'>,
  outside: readonly Message[],
): Message[] {
  const indexed = store.conversation(id);
  const extra = outside.filter(
    (hit) => hit.conversation === id && !indexed.some((held) => sameRef(held, hit)),
  );
  return [...indexed, ...extra].sort((a, b) => a.date.localeCompare(b.date));
}
