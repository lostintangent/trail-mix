import PostalMime, {
  type Address as PostalAddress,
  type Attachment,
  type Email,
} from 'postal-mime';
import type { ReadMessage } from '../../composer/index.ts';
import {
  isInline,
  messageIdOf,
  oneClickUnsubscribe,
  referencesOf,
  refKey,
  type AccountId,
  type Address,
  type Body,
  type MessageRef,
  type MimeAttachment,
} from '../../mail/core/index.ts';
import type { MailProvider } from '../../providers/index.ts';
import type { EnvelopeIndex } from './envelope-index.ts';
import { keyOf as columnsOf, noteIn } from './rows.ts';
import type { Sql } from './schema.ts';

/**
 * The Body cache: each message's raw bytes in the bucket, under the member's own prefix, fetched
 * from its server the first time they're asked for and kept while the index holds the message. A
 * draft this Mailroom saved is kept as it wrote it. A body whose message leaves the index, or that
 * the index never held, goes at a later wake.
 */
export type BodyCache = ReturnType<typeof bodyCache>;

/** How many cached bodies one wake lets go or lists, in batches as large as a bucket takes. */
export type BodyBatches = { wake: number; delete: number };

const BODIES_LET_GO: BodyBatches = { wake: 10_000, delete: 1_000 };

export function bodyCache(ports: {
  bucket: R2Bucket;
  member: string;
  sql: Sql;
  store: Pick<EnvelopeIndex, 'reads'>;
  provider: (account: AccountId) => Promise<MailProvider>;
  /** Whether a message is the index's or the last full-text search found it, so it may be fetched. */
  isKnown: (ref: MessageRef) => boolean;
  /** The names whose Authentication-Results an account's mail is verified by. */
  signersOf: (account: AccountId) => readonly string[];
}) {
  const { bucket, member, sql, store } = ports;
  /** Drafts this Mailroom filed, whose attachments the next version may carry before sync sees it. */
  const drafts = new Set<string>();

  /**
   * Notes that the cache owes a message's body a delete, should it hold one: a message the index
   * let go, a full-text result's, which no sync will report gone, or a draft a newer one replaced.
   */
  const oweBody = (ref: MessageRef) => noteIn(sql, 'gone_bodies', ref);

  /** Messages whose cached bodies are owed a delete, at most `most` of them. */
  const owed = (most: number) =>
    sql.all<MessageRef>(
      `SELECT account, path, uid_validity AS uidValidity, uid FROM gone_bodies LIMIT ?`,
      most,
    );

  const keyOf = (ref: MessageRef) =>
    `${member}/${ref.account}/${encodeURIComponent(ref.path)}/${ref.uidValidity}/${ref.uid}`;

  /** The message a key in the cache keeps the body of, or nothing for a key of another shape. */
  const refOf = (key: string): MessageRef | undefined => {
    const prefix = `${member}/`;
    if (!key.startsWith(prefix)) return undefined;
    const [account, path, uidValidity = '', uid = '', ...more] = key
      .slice(prefix.length)
      .split('/');
    const isNumber = (part: string) => /^\d+$/.test(part);
    if (!account || path === undefined || more.length || !isNumber(uidValidity) || !isNumber(uid))
      return undefined;
    try {
      return {
        account,
        path: decodeURIComponent(path),
        uidValidity: Number(uidValidity),
        uid: Number(uid),
      };
    } catch {
      // Not a path `encodeURIComponent` wrote.
      return undefined;
    }
  };

  /** A message's raw bytes: from the cache, or from the server once and kept from then on. */
  const bytes = async (ref: MessageRef): Promise<Uint8Array<ArrayBuffer> | null> => {
    const key = keyOf(ref);
    const cached = await bucket.get(key);
    if (cached) return new Uint8Array(await cached.arrayBuffer());
    if (!ports.isKnown(ref) && !drafts.has(refKey(ref))) return null;
    const stream = await (await ports.provider(ref.account)).body(ref);
    const fetched = new Uint8Array(await new Response(stream).arrayBuffer());
    await bucket.put(key, fetched);
    // A draft just saved is indexed by the sync its save owes.
    if (!store.reads.message(ref) && !drafts.has(refKey(ref))) oweBody(ref);
    return fetched;
  };

  /** One attachment of a message, by its place among them, as `Body.attachments` numbers them. */
  const attachment = async (ref: MessageRef, index: number) => {
    const held = await bytes(ref);
    return held && attachmentOf(held, index);
  };

  /** A message's bytes, or the reason it's gone. */
  const still = async (ref: MessageRef) => {
    const held = await bytes(ref);
    if (!held) throw new Error('That message is no longer in this mailbox.');
    return held;
  };

  /** The address a message's one-click unsubscribe names, if its account's mail vouches for it. */
  const oneClickIn = (held: Uint8Array, account: AccountId) =>
    oneClickUnsubscribe(headerOf(held), ports.signersOf(account));

  return {
    bytes,
    attachment,

    /**
     * The address a message's one-click unsubscribe names, read from its bytes as the reader was
     * shown it, so an unsubscribe checks the offer again from the message itself.
     */
    oneClickOf: async (ref: MessageRef) => oneClickIn(await still(ref), ref.account),

    /** A message's body as the reader shows it, with the one-click unsubscribe it offers. */
    async read(ref: MessageRef): Promise<Body> {
      const held = await still(ref);
      const parsed = await PostalMime.parse(held);
      const unsubscribe = oneClickIn(held, ref.account);
      return {
        ...contentOf(parsed),
        attachments: parsed.attachments.map((each, index) => {
          const { content, ...part } = attachmentIn(each, index);
          return {
            id: String(index),
            ...part,
            size: content.byteLength,
            inline: isInline({ ...each, type: each.mimeType }),
          };
        }),
        ...(unsubscribe ? { unsubscribe } : {}),
      };
    },

    /**
     * A message as its own bytes say, apart from the index: who it is from and to, its subject and
     * threading, its parts and every file with its bytes, numbered as `read` numbers them. Null when
     * the message is gone.
     */
    async readMessage(ref: MessageRef): Promise<ReadMessage | null> {
      const held = await bytes(ref);
      if (!held) return null;
      const parsed = await PostalMime.parse(held);
      return {
        messageId: messageIdOf(parsed.messageId),
        references: referencesOf(parsed.references, parsed.inReplyTo),
        from: addressesIn(parsed.from && [parsed.from])[0] ?? { email: '' },
        to: addressesIn(parsed.to),
        cc: addressesIn(parsed.cc),
        subject: parsed.subject ?? '',
        ...contentOf(parsed),
        attachments: parsed.attachments.map(attachmentIn),
      };
    },

    /** A message's raw bytes, for the Worker's route. Null means the message is gone. */
    async source(ref: MessageRef): Promise<ReadableStream<Uint8Array> | null> {
      const held = await bytes(ref);
      return held && new Blob([held]).stream();
    },

    /** One attachment's bytes, for the Worker's route. Null means the message or part is gone. */
    async part(
      ref: MessageRef,
      id: string,
    ): Promise<{ body: ReadableStream<Uint8Array>; type: string; name: string } | null> {
      if (!/^\d{1,4}$/.test(String(id))) return null;
      const held = await attachment(ref, Number(id));
      if (!held) return null;
      return {
        // The Workers runtime types a Blob's stream loosely, as ReadableStream<any>, so it's named here.
        body: new Blob([held.content]).stream() as ReadableStream<Uint8Array>,
        type: held.type,
        name: held.name,
      };
    },

    /** Keeps the bytes of a draft this Mailroom filed, as it wrote them. */
    async keep(ref: MessageRef, raw: Uint8Array) {
      await bucket.put(keyOf(ref), raw);
    },

    /** Notes a draft this Mailroom filed, which is kept before the index holds it. */
    filed(ref: MessageRef) {
      drafts.add(refKey(ref));
    },

    /** Lets a draft a newer version replaced go, so the cache keeps only the newest's bytes. */
    replaced(ref: MessageRef) {
      drafts.delete(refKey(ref));
      oweBody(ref);
    },

    /**
     * Deletes the cached bodies owed a delete, a bucket's batch at a time, and clears what was owed
     * once each batch is gone, so a wake that ends midway leaves the rest, and the batch it was
     * deleting, for the next. Returns whether more are owed than one wake lets go.
     */
    async letGo(): Promise<boolean> {
      for (let gone = 0; gone < BODIES_LET_GO.wake; gone += BODIES_LET_GO.delete) {
        const refs = owed(BODIES_LET_GO.delete);
        if (refs.length === 0) return false;
        await bucket.delete(refs.map(keyOf));
        sql.run(
          `DELETE FROM gone_bodies WHERE (account, path, uid_validity, uid) IN (
             SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
                    json_extract(value, '$[2]'), json_extract(value, '$[3]')
             FROM json_each(?))`,
          JSON.stringify(refs.map(columnsOf)),
        );
      }
      return owed(1).length > 0;
    },

    /**
     * Sweeps the cache once, as a version asks after a release that kept each body after its
     * message left: a page of the bucket at a time, it lets go every body whose message the index
     * doesn't hold, unless it is a draft just saved, and notes the last key it listed, so a wake cut
     * short or a restart goes on from there. Returns whether more is left than one wake lists.
     */
    async sweep(batches = BODIES_LET_GO): Promise<boolean> {
      for (let listed = 0; listed < batches.wake; listed += batches.delete) {
        const [sweep] = sql.all<{ after: string | null }>(`SELECT after FROM body_sweep`);
        if (!sweep) return false;
        const page = await bucket.list({
          prefix: `${member}/`,
          limit: batches.delete,
          ...(sweep.after === null ? {} : { startAfter: sweep.after }),
        });
        const strays = page.objects.flatMap(({ key }) => {
          const ref = refOf(key);
          const isKept = !ref || store.reads.message(ref) || drafts.has(refKey(ref));
          return isKept ? [] : [key];
        });
        if (strays.length) await bucket.delete(strays);
        const last = page.objects.at(-1)?.key;
        if (!page.truncated) sql.run(`DELETE FROM body_sweep`);
        else if (last) sql.run(`UPDATE body_sweep SET after = ?`, last);
      }
      return sql.all(`SELECT 1 FROM body_sweep`).length > 0;
    },

    /** Deletes every body under a prefix of the member's: one account's, or all of theirs. */
    async forget(prefix: string) {
      for (let cursor: string | undefined; ;) {
        const listed = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
        if (listed.objects.length) await bucket.delete(listed.objects.map((o) => o.key));
        if (!listed.truncated) return;
        cursor = listed.cursor;
      }
    },
  };
}

/** One attachment of a raw message, by its place among them, as `Body.attachments` numbers them. */
async function attachmentOf(bytes: Uint8Array, index: number): Promise<MimeAttachment | undefined> {
  const attachment = (await PostalMime.parse(bytes)).attachments[index];
  return attachment && attachmentIn(attachment, index);
}

/** A parsed message's text, HTML and headers, as a body and a read message both hold them. */
const contentOf = (parsed: Email): Pick<Body, 'html' | 'text' | 'headers'> => ({
  ...(parsed.html === undefined ? {} : { html: parsed.html }),
  ...(parsed.text === undefined ? {} : { text: parsed.text }),
  headers: parsed.headers.map((header) => [header.originalKey, header.value]),
});

/** Parsed addresses, a group's members in its place, leaving out any without an address. */
const addressesIn = (list: PostalAddress[] | undefined): Address[] =>
  (list ?? [])
    .flatMap((entry) => entry.group ?? [entry])
    .flatMap(({ name, address }) =>
      address ? [{ ...(name ? { name } : {}), email: address }] : [],
    );

/** A parsed attachment as the Mailroom names it, at its place among the message's. */
const attachmentIn = (attachment: Attachment, index: number): MimeAttachment => ({
  name: attachment.filename ?? `Attachment ${index + 1}`,
  type: attachment.mimeType,
  // postal-mime gives an attachment's content as an ArrayBuffer unless asked for a string.
  content: new Uint8Array(attachment.content as ArrayBuffer),
  ...(attachment.contentId ? { contentId: attachment.contentId.replace(/^<|>$/g, '') } : {}),
});

/** A raw message's header, as text: its bytes up to the first empty line. */
function headerOf(bytes: Uint8Array): string {
  let end = bytes.length;
  for (let at = bytes.indexOf(LF); at >= 0; at = bytes.indexOf(LF, at + 1)) {
    const next = bytes[at + 1] === CR ? at + 2 : at + 1;
    if (bytes[next] === LF || next >= bytes.length) {
      end = at + 1;
      break;
    }
  }
  return new TextDecoder().decode(bytes.subarray(0, end));
}

const LF = 0x0a;
const CR = 0x0d;
