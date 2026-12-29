import {
  isInline,
  isVerified,
  messageIdOf,
  previewFrom,
  referencesOf,
  type Address,
  type Envelope,
  type Flags,
  type MessageRef,
} from '../../../mail/core/index.ts';

/**
 * Envelopes from what an IMAP server reports. Fetching is the provider's work, and this turns the
 * answer into the vocabulary: addresses, the headers that link conversations and lists, whether a
 * message has attachments, a preview, and whether the account's own server vouched for its sender.
 * The shapes below are the parts of IMAP's answer used.
 */

/** A node of BODYSTRUCTURE. */
export type Structure = {
  part?: string;
  type: string;
  parameters?: Record<string, string>;
  encoding?: string;
  disposition?: string;
  id?: string;
  childNodes?: Structure[];
};

type ImapAddress = { name?: string; address?: string };

type ImapEnvelope = {
  date?: Date | string;
  subject?: string;
  messageId?: string;
  inReplyTo?: string;
  from?: ImapAddress[];
  to?: ImapAddress[];
  cc?: ImapAddress[];
};

export type ImapMessage = {
  ref: MessageRef;
  flags: Flags;
  envelope: ImapEnvelope;
  /** The raw References, List-Id, List-Unsubscribe and Authentication-Results lines, in order. */
  headers: string;
  structure?: Structure;
  /** When IMAP's envelope has no date. */
  internalDate?: Date | string;
  /**
   * The decoded start of the parts `previewPartsOf` names: the plain text, and the HTML when the
   * plain text is missing or has no words to read.
   */
  previews: Previews;
};

export type Previews = { plain?: string; html?: string };

/**
 * A message's envelope. `authServers` are the names the account's server signs its
 * Authentication-Results with, as its preset gives them.
 */
export function envelopeOf(message: ImapMessage, authServers: readonly string[] = []): Envelope {
  const { ref, flags, envelope, structure } = message;
  const headers = headerValues(message.headers);
  const listId = idIn(headers.get('list-id'));
  const unsubscribe = headers.get('list-unsubscribe');
  const date = envelope.date ?? message.internalDate;
  const from = addressesOf(envelope.from)[0] ?? { email: '' };
  return {
    ...ref,
    messageId: messageIdOf(envelope.messageId),
    references: referencesOf(headers.get('references'), envelope.inReplyTo),
    from,
    to: addressesOf(envelope.to),
    cc: addressesOf(envelope.cc),
    subject: envelope.subject ?? '',
    date: date ? new Date(date).toISOString() : new Date(0).toISOString(),
    preview: previewFrom(message.previews),
    flags,
    hasAttachments: structure ? hasAttachments(structure) : false,
    ...(listId ? { list: { id: listId, ...(unsubscribe ? { unsubscribe } : {}) } } : {}),
    verified: isVerified(message.headers, authServers, from.email),
  };
}

/** A part a preview may be read from, as a fetch of its start names it. */
export type PreviewPart = { part: string; charset?: string; encoding?: string };

/**
 * The parts a preview is read from: the first plain text part and the first HTML part, never one
 * that is an attachment. The HTML is read only when the plain text gives no preview.
 */
export function previewPartsOf(structure: Structure | undefined): {
  plain?: PreviewPart;
  html?: PreviewPart;
} {
  const leaves = structure
    ? leavesOf(structure)
        .map(({ leaf }) => leaf)
        .filter((leaf) => leaf.disposition !== 'attachment')
    : [];
  const plain = leaves.find((leaf) => leaf.type === 'text/plain');
  const html = leaves.find((leaf) => leaf.type === 'text/html');
  return {
    ...(plain ? { plain: partOf(plain) } : {}),
    ...(html ? { html: partOf(html) } : {}),
  };
}

function partOf(leaf: Structure): PreviewPart {
  return {
    // A message that is a single part has no part number. Its text is the part called TEXT.
    part: leaf.part ?? 'TEXT',
    ...(leaf.parameters?.charset ? { charset: leaf.parameters.charset } : {}),
    ...(leaf.encoding ? { encoding: leaf.encoding } : {}),
  };
}

/**
 * Whether a message has an attachment: a file its Body lists that isn't inline, as `isInline`
 * reads it.
 */
export function hasAttachments(structure: Structure): boolean {
  return filesOf(structure).some(
    ({ leaf, related }) =>
      !isInline({ type: leaf.type, contentId: leaf.id, disposition: leaf.disposition, related }),
  );
}

/**
 * A message's files, as the Mailroom's parser lists them in its Body: every part but its text and
 * HTML, each with whether it lies in a multipart/related. A message forwarded inline, as a digest's
 * are, is read for its own files instead. One a bounce reports on is listed whole, which changes
 * nothing here, since the report beside it is a file too.
 */
function filesOf(message: Structure): Leaf[] {
  return leavesOf(message).flatMap((each) => {
    const { leaf } = each;
    if (leaf.type === 'message/rfc822' && isForwardedInline(leaf)) {
      return leaf.childNodes?.[0] ? filesOf(leaf.childNodes[0]) : [];
    }
    const text = leaf.type === 'text/plain' || leaf.type === 'text/html';
    return text && leaf.disposition !== 'attachment' ? [] : [each];
  });
}

/** A message read into the one around it: one not marked as an attachment, nor encoded. */
function isForwardedInline(leaf: Structure): boolean {
  const encoded = leaf.encoding === 'base64' || leaf.encoding === 'quoted-printable';
  return !encoded && (leaf.disposition || 'inline') === 'inline';
}

type Leaf = { leaf: Structure; related: boolean };

/** A part's leaves, each with whether it lies in a multipart/related. A message inside is one. */
function leavesOf(node: Structure, related = false): Leaf[] {
  if (!node.type.startsWith('multipart/')) return [{ leaf: node, related }];
  const inRelated = related || node.type === 'multipart/related';
  return (node.childNodes ?? []).flatMap((child) => leavesOf(child, inRelated));
}

function addressesOf(list: ImapAddress[] | undefined): Address[] {
  return (list ?? []).flatMap(({ name, address: email }) =>
    email ? [name ? { name, email } : { email }] : [],
  );
}

/** Header lines by lowercase name, with folding undone. */
function headerValues(block: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of block.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0)
      values.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return values;
}

function idIn(header: string | undefined) {
  return /<([^>]+)>/.exec(header ?? '')?.[1] ?? header?.trim() ?? '';
}
