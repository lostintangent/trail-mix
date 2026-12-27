import { expect, test } from 'bun:test';
import {
  accountChangeOf,
  accountOf,
  conversationOf,
  draftOf,
  flagsOf,
  instantOf,
  keptOf,
  messagesOf,
  optional,
  pageAtOf,
  refOf,
  saveOf,
  sendOf,
  setupOf,
  signInOf,
  viewOf,
  waitedOf,
} from './input.ts';

// What a browser sends reaches the Mailroom only through these checks.

test('a ref keeps the four fields that name a message and nothing else', () => {
  const sent = { account: 'a', path: 'INBOX', uidValidity: 7, uid: 42, member: 'eve@example.com' };
  expect(refOf(sent)).toEqual({ account: 'a', path: 'INBOX', uidValidity: 7, uid: 42 });
  for (const uid of [0, -1, 1.5, '42', 2 ** 32]) {
    expect(() => refOf({ ...sent, uid })).toThrow(TypeError);
  }
});

test('a view is one of the shapes a list shows, and a search carries its text', () => {
  const lunch = { in: 'search', text: 'lunch' } as const;
  expect(viewOf({ in: 'inbox', folder: { account: 'a', path: 'INBOX' } })).toEqual({ in: 'inbox' });
  expect(viewOf({ in: 'search', text: ' lunch ', fullText: 'yes' })).toEqual(lunch);
  // Only a folder or the unified Inbox shows only its unread conversations, and only when it says so.
  expect(viewOf({ in: 'inbox', unread: true })).toEqual({ in: 'inbox', unread: true });
  expect(viewOf({ in: 'inbox', unread: 'yes' })).toEqual({ in: 'inbox' });
  expect(viewOf({ in: 'flagged', unread: true })).toEqual({ in: 'flagged' });
  expect(viewOf({ ...lunch, unread: true })).toEqual(lunch);
  expect(() => viewOf({ in: 'everything' })).toThrow(TypeError);
  expect(() => viewOf({ in: 'folder', folder: { account: 'a' } })).toThrow(TypeError);
  expect(() => viewOf('inbox')).toThrow(TypeError);
});

test('a search is scoped to a list it can read, and refuses one it can’t rather than drop it', () => {
  const lunch = { in: 'search', text: 'lunch' } as const;
  const folder = { account: 'a', path: 'Sent' };
  expect(viewOf({ ...lunch, within: { in: 'folder', folder, unread: true } })).toEqual({
    ...lunch,
    within: { in: 'folder', folder },
  });
  expect(viewOf({ ...lunch, within: { in: 'flagged' } })).toEqual({
    ...lunch,
    within: { in: 'flagged' },
  });
  expect(viewOf({ ...lunch, within: null })).toEqual(lunch);
  for (const within of [{ in: 'drafts' }, { in: 'folder' }, { in: 'search' }, 'inbox', []]) {
    expect(() => viewOf({ ...lunch, within })).toThrow(TypeError);
  }
});

test('a list keeps open a conversation or a bundle it names, or nothing', () => {
  expect(keptOf(undefined)).toBeUndefined();
  expect(keptOf(null)).toBeUndefined();
  expect(keptOf('a:inbox:%3Cx%40y%3E')).toBe('a:inbox:%3Cx%40y%3E');
  for (const kept of ['', 42, ['a'], 'x'.repeat(1001)])
    expect(() => keptOf(kept)).toThrow(TypeError);
});

test('a command’s messages are refs, or a bundle’s through the instant its row showed', () => {
  const ref = { account: 'a', path: 'INBOX', uidValidity: 7, uid: 42 };
  expect(messagesOf([{ ...ref, member: 'eve@example.com' }])).toEqual([ref]);
  const bundle = 'a:trailmix-demo%2Ftoy-box';
  expect(messagesOf({ bundle, through: '2026-11-09T13:00:00+01:00', all: true })).toEqual({
    bundle,
    through: '2026-11-09T12:00:00.000Z',
  });
  for (const named of ['a::%3Cx%40github.com%3E', 'a:toy-box', ':owner%2Frepo', 'a:%E0%A4%A']) {
    expect(() => messagesOf({ bundle: named, through: '2026-11-09T12:00:00Z' })).toThrow(TypeError);
  }
  expect(() => messagesOf({ bundle, through: 'yesterday' })).toThrow(TypeError);
  expect(() => messagesOf({ bundle })).toThrow(TypeError);
});

test('an argument left out before a later one arrives as null, and reads as left out', () => {
  // `send(draft, undefined, 4000)` reaches the Mailroom as `[draft, null, 4000]`.
  expect(optional(null, instantOf)).toBeUndefined();
  expect(optional(undefined, waitedOf)).toBeUndefined();
  expect(optional(4000, waitedOf)).toBe(4000);
  for (const wait of [-1, Number.NaN, Number.POSITIVE_INFINITY, '4000']) {
    expect(() => optional(wait, waitedOf)).toThrow(TypeError);
  }
});

test('a page starts at a position, or around a row named by its id and nothing else', () => {
  expect(pageAtOf(null)).toBe(0);
  expect(pageAtOf(50)).toBe(50);
  expect(pageAtOf({ around: 'c1', member: 'eve@example.com' })).toEqual({ around: 'c1' });
  for (const at of [
    -1,
    1.5,
    '50',
    [],
    { around: 5 },
    { around: '' },
    { around: 'c'.repeat(1001) },
  ]) {
    expect(() => pageAtOf(at)).toThrow(TypeError);
  }
});

test('an id is text within its length, or else says what it isn’t', () => {
  const ids = [
    [accountOf, 'an account', 100],
    [conversationOf, 'a conversation', 1000],
    [sendOf, 'a send', 100],
    [saveOf, 'a save', 100],
    [(around: unknown) => pageAtOf({ around }), 'a row of a list', 1000],
  ] as const;
  for (const [read, what, max] of ids) {
    expect(() => read('x'.repeat(max))).not.toThrow();
    for (const id of ['', 7, null, 'x'.repeat(max + 1)]) {
      expect(() => read(id)).toThrow(`That isn’t ${what}.`);
    }
  }
});

test('a flag change names only the three flags, each on or off', () => {
  expect(flagsOf({ seen: true, flagged: false })).toEqual({ seen: true, flagged: false });
  expect(() => flagsOf({ seen: 'true' })).toThrow(TypeError);
  expect(() => flagsOf({ deleted: true })).toThrow(TypeError);
});

test('an account change keeps only a name, a From name, a stamp and a signature', () => {
  expect(accountChangeOf({ name: ' Work ', status: 'ready', allowImagesFrom: ['x'] })).toEqual({
    name: 'Work',
  });
  expect(accountChangeOf({ signature: '' })).toEqual({ signature: '' });
  expect(accountChangeOf({ fromName: ' Ada Lovelace ' })).toEqual({ fromName: 'Ada Lovelace' });
  // Empty, it says to remove the name.
  expect(accountChangeOf({ fromName: '' })).toEqual({ fromName: '' });
  expect(() => accountChangeOf({ fromName: 'Ada\r\nBcc: eve@example.com' })).toThrow(TypeError);
  expect(() => accountChangeOf({ stamp: 'pink' })).toThrow(TypeError);
  expect(() => accountChangeOf({ name: '  ' })).toThrow(TypeError);
});

const imap = { host: 'imap.example.com', port: 993, secure: true };
const smtp = { host: 'smtp.example.com', port: 465, secure: true };
const account = { provider: 'imap' as const, name: 'Me', address: 'me@example.com' };

test('an IMAP account needs both hosts unless a preset supplies them, and keeps its password as typed', () => {
  expect(setupOf({ ...account, preset: 'zoho', password: ' p ' })).toEqual({
    ...account,
    preset: 'zoho',
    password: ' p ',
  });
  expect(() => setupOf({ ...account, password: 'p', imap })).toThrow(TypeError);
  expect(() =>
    setupOf({ ...account, password: 'p', imap, smtp: { ...smtp, host: 'evil host/x' } }),
  ).toThrow(TypeError);
  expect(() => setupOf({ ...account, preset: 'gmail', password: 'p' })).toThrow(TypeError);
  // Outlook takes no password, and signs in with signIn instead.
  expect(() => setupOf({ ...account, preset: 'outlook', password: 'p' })).toThrow(TypeError);
});

test('a sign-in is for a new account at a preset that signs in, or for an account', () => {
  const outlook = { preset: 'outlook', name: 'Outlook', address: 'me@outlook.com' } as const;
  expect(signInOf({ ...outlook, password: 'p' })).toEqual(outlook);
  expect(signInOf('a1')).toBe('a1');
  // Outlook's hosts are Microsoft's, whatever a browser sends.
  expect(signInOf({ ...outlook, imap, smtp })).toEqual(outlook);
  expect(() => signInOf({ ...outlook, preset: 'zoho' })).toThrow(TypeError);
  expect(() => signInOf({ ...outlook, preset: 'gmail' })).toThrow(TypeError);
  expect(() => signInOf({ ...outlook, preset: undefined })).toThrow(TypeError);
  expect(() => signInOf({ ...outlook, address: 'not an address' })).toThrow(TypeError);
});

test('a preset keeps the hosts its account lists, both or neither', () => {
  expect(setupOf({ ...account, preset: 'zoho', password: 'p', imap, smtp })).toEqual({
    ...account,
    preset: 'zoho',
    imap,
    smtp,
    password: 'p',
  });
  // Half a pair would reach one of the account's servers and one of somebody else's.
  expect(() => setupOf({ ...account, preset: 'zoho', password: 'p', imap })).toThrow(TypeError);
  expect(() => setupOf({ ...account, preset: 'zoho', password: 'p', smtp })).toThrow(TypeError);
  expect(() =>
    setupOf({ ...account, preset: 'zoho', password: 'p', imap, smtp: { ...smtp, port: 0 } }),
  ).toThrow(TypeError);
});

test('an account’s From name is one line, and an empty one is no name', () => {
  const zoho = { ...account, preset: 'zoho' as const, password: 'p' };
  expect(setupOf({ ...zoho, fromName: ' Ada Lovelace ' })).toEqual({
    ...zoho,
    fromName: 'Ada Lovelace',
  });
  expect(setupOf({ ...zoho, fromName: '' })).toEqual(zoho);
  expect(() => setupOf({ ...zoho, fromName: 'Ada\nBcc: eve@example.com' })).toThrow(TypeError);
  const outlook = { preset: 'outlook', name: 'Me', address: 'me@outlook.com' } as const;
  expect(signInOf({ ...outlook, fromName: ' Ada ' })).toEqual({ ...outlook, fromName: 'Ada' });
  expect(() => signInOf({ ...outlook, fromName: 'Ada\nBcc: eve@example.com' })).toThrow(TypeError);
});

const ref = { account: 'a', path: 'Drafts', uidValidity: 7, uid: 3 };
const chart = { name: 'chart.png', type: 'image/png', content: new Uint8Array([137, 80]) };
const draft = {
  account: 'a',
  to: [{ name: 'Sam Rivera', email: 'sam@example.com' }],
  cc: [],
  bcc: [],
  subject: 'Lunch',
  markdown: '  Thursday?\n\n![chart](cid:chart@trailmix.invalid)\n',
  attachments: [
    { file: chart, contentId: 'chart@trailmix.invalid' },
    { in: ref, id: '2' },
  ],
};

test('a draft keeps what its message needs, and its Markdown as typed', () => {
  expect(draftOf({ ...draft, from: 'boss@example.com', messageId: '<x@y>' })).toEqual(draft);
  expect(draftOf({ ...draft, inReplyTo: ref }).inReplyTo).toEqual(ref);
});

test('a draft forwards a message or answers one, never both', () => {
  expect(draftOf({ ...draft, forwards: ref }).forwards).toEqual(ref);
  expect(() => draftOf({ ...draft, forwards: ref, inReplyTo: ref })).toThrow(TypeError);
});

test('a file’s type is its essence, and one the browser didn’t know is plain bytes', () => {
  const typed = (type: string) =>
    draftOf({ ...draft, attachments: [{ file: { ...chart, type } }] }).attachments[0];
  expect(typed('text/plain;charset=utf-8')).toEqual({ file: { ...chart, type: 'text/plain' } });
  expect(typed('')).toEqual({ file: { ...chart, type: 'application/octet-stream' } });
  expect(typed('Image/PNG')).toEqual({ file: chart });
});

test('every header a draft fills is one line', () => {
  const headerSplitting = [
    { subject: 'Lunch\r\nBcc: eve@example.com' },
    { to: [{ name: 'Sam\nBcc: eve@example.com', email: 'sam@example.com' }] },
    { attachments: [{ file: { ...chart, name: 'chart.png\r\nX: y' } }] },
  ];
  for (const change of headerSplitting) {
    expect(() => draftOf({ ...draft, ...change })).toThrow(TypeError);
  }
});

test('an attachment is a typed file with its bytes, or one held by a message', () => {
  const refused = [
    { file: { ...chart, content: 'iVBORw0KGgo=' } },
    { file: { ...chart, content: [137, 80] } },
    { file: { ...chart, type: 'png' } },
    { file: chart, contentId: '<chart@trailmix.invalid>' },
    { in: ref, id: '../2' },
    { in: { ...ref, uid: 0 }, id: '2' },
  ];
  for (const attachment of refused) {
    expect(() => draftOf({ ...draft, attachments: [attachment] })).toThrow(TypeError);
  }
});
