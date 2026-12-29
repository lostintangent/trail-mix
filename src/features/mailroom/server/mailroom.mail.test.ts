// The Mailroom on the local Workers runtime, against the test mail server: accounts, sync, the
// envelope index, hints, the body cache, and what each member can reach.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  isBundle,
  refOf,
  type Account,
  type Body,
  type ConversationSummary,
  type Folder,
  type Hint,
  type Message,
  type MessageRef,
  type Moved,
  type Outgoing,
  type SearchedList,
} from '../../mail/core/index.ts';
import { RESTARTED, UNDO_SECONDS } from '../../outbox/core/index.ts';
import PostalMime from 'postal-mime';
import { PAGE_SIZE, type Answered, type Page, type ThisDevice } from '../client/contract.ts';
import {
  deliver,
  empty,
  fileSentCopies,
  inFolder,
  overImap,
  pauseSending,
  refuseSubmissionSignIn,
  resetUidValidity,
  settled,
  start,
  stop,
  users,
  type User,
} from '../../../../tests/mail-server/server.ts';
import { mailrooms, member, setupOf } from '../../../../tests/mailrooms.ts';
import { LOGO, message, multipart } from '../../../../tests/message.ts';
import type { LocalWorker } from '../../../../tests/workerd.ts';
import { WAKE } from './sync.ts';
import type { Searched, Synced, Wake } from './test-worker.ts';

const { alice, bob } = users;
const AT = '2026-11-09T12:00:00.000Z';
const DAY = 24 * 60 * 60_000;
/** How long ago a press was whose undo window has closed, so its send goes at once. */
const WINDOW_AGO = UNDO_SECONDS * 1000;
const setup = { ...setupOf(alice, 'Alice'), fromName: 'Alice Liddell' };

describe('The Mailroom', () => {
  let worker: LocalWorker;
  let account: Account;
  const ada = member('ada', () => worker);
  const bea = member('bea', () => worker);
  const fay = member('fay', () => worker);

  beforeAll(async () => {
    await start('full');
    await empty(alice.email);
    await seed();
    worker = await mailrooms();
  }, 120_000);

  afterAll(async () => {
    worker?.stop();
    await stop();
  });

  test('answers a browser’s call with how long it took, saying when it started for it', async () => {
    const answer = (name: string) => fay.call<Answered>('answer', { name, args: [] }, Date.now());
    // Fay's Mailroom has never run, and her first call starts it.
    expect(await answer('accounts')).toMatchObject({ value: [], cold: true });
    const again = await answer('accounts');
    expect(again).toMatchObject({ value: [], cold: false, spent: [] });
    expect(again.reached).toBeGreaterThanOrEqual(0);
    expect(again.ran).toBeGreaterThanOrEqual(0);
    await fay.call('restart').catch(() => {});
    expect(await answer('folders')).toMatchObject({ value: [], cold: true });
    // Only what a browser may ask: the Worker's own calls and a test's are refused.
    for (const name of ['restart', 'alarm']) {
      await expect(answer(name)).rejects.toThrow('That isn’t something a browser can ask');
    }
  });

  test('refuses an account in its hosts’ own words, and keeps nothing', async () => {
    const closed = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const nowhere = { host: 'localhost', port: closed.port!, secure: true };
    await closed.stop(true);
    const refusal = (attempt: Partial<typeof setup>) =>
      ada.call('addAccount', { ...setup, ...attempt }).then(
        () => 'kept',
        (error: Error) => error.message,
      );

    await expect(refusal({ password: 'not-the-password' })).resolves.toBe(
      'localhost refused the password: [AUTHENTICATIONFAILED] Authentication failed.',
    );
    await expect(refusal({ imap: nowhere })).resolves.toBe(
      `Trail Mix couldn’t reach localhost on port ${nowhere.port}.`,
    );
    await expect(refusal({ smtp: nowhere })).resolves.toBe(
      `Trail Mix couldn’t reach localhost on port ${nowhere.port}.`,
    );
    // The IMAP host takes the password, and the SMTP host turns it away.
    refuseSubmissionSignIn(alice.email, true);
    try {
      await expect(refusal({})).resolves.toBe(
        'localhost refused the password: 535 5.7.139 Authentication unsuccessful, SMTP AUTH is disabled',
      );
    } finally {
      refuseSubmissionSignIn(alice.email, false);
    }

    expect(await ada.call('accounts')).toEqual([]);
    const stored = await ada.call<Stored>('stored');
    expect(stored.tables.credentials).toEqual([]);
  }, 60_000);

  test('connects an account once both its hosts take the password, and keeps it only sealed', async () => {
    account = await ada.call<Account>('addAccount', setup);
    expect(await ada.call<number>('imapLoadCount')).toBeGreaterThan(0);
    expect(account).toMatchObject({ name: 'Alice', address: alice.email, stamp: 'vermilion' });
    await ada.ready();

    const stored = await ada.call<Stored>('stored');
    expect(stored.tables.credentials).toHaveLength(1);
    expect(JSON.stringify(stored.tables)).not.toContain(alice.password);
    expect(JSON.stringify(await ada.call('accounts'))).not.toContain(alice.password);
  }, 60_000);

  test('fills the index from the server, with folders by role and conversations newest first', async () => {
    const folders = await ada.call<Folder[]>('folders');
    expect(folders.find((folder) => folder.role === 'inbox')).toMatchObject({
      path: 'INBOX',
      total: 3,
      unread: 3,
    });
    const inbox = await ada.page({ in: 'inbox' });
    expect(inbox.map((row) => row.subject)).toEqual(['Re: Lunch', 'Tickets', 'Garden']);
    // The reply in Inbox and the question in Sent are one conversation.
    expect(inbox[0]).toMatchObject({ count: 2, unread: 1 });
    const thread = await ada.call<Message[]>('conversation', inbox[0]!.id);
    expect(thread.map((message) => message.path)).toEqual(['Sent', 'INBOX']);
  });

  test('says how much of a call’s time went to its mail server, and how much of that to the folder', async () => {
    const [tickets] = await ada.call<Message[]>(
      'conversation',
      (await ada.page({ in: 'inbox' }))[1]!.id,
    );
    const open = () =>
      ada.call<Answered>('answer', { name: 'body', args: [refOf(tickets!)] }, Date.now());
    const fetched = await open();
    expect(fetched.spent.map(({ name }) => name)).toEqual(['connect', 'imap', 'folder']);
    const [connect, imap, folder] = fetched.spent.map(({ ms }) => ms!);
    expect(folder).toBeLessThanOrEqual(imap!);
    expect(connect! + imap!).toBeLessThanOrEqual(fetched.ran);
    // Kept from then on, the body costs its server nothing, and says so by saying nothing.
    expect((await open()).spent).toEqual([]);
  });

  test('tells every open device about new mail within five seconds, and nothing else', async () => {
    const wakes = (await ada.call<Wake[]>('wakeLog')).length;
    const devices = [ada.device(), ada.device()];
    const elsewhere = bea.device();
    // Opening a device checks the account at once, and the Inbox is watched from then on.
    await Promise.all([...devices, elsewhere].map((device) => device.opened));
    await ada.until(async () => (await ada.call<Wake[]>('wakeLog')).length > wakes);

    const sent = Date.now();
    await deliver(alice.email, message({ id: 'arriving', subject: 'Arriving now' }));
    await Promise.all(
      devices.map((device) =>
        device.next((hint) => hint.changed === 'conversations' && hint.folder.path === 'INBOX'),
      ),
    );
    // Nothing changed when they opened, so the check hinted nothing: a socket's hints come in
    // order, and any it sent would have come before the new mail's.
    const arrived: Hint = {
      changed: 'conversations',
      folder: { account: account.id, path: 'INBOX' },
    };
    expect(devices.map(({ hints }) => hints[0])).toEqual([arrived, arrived]);
    await ada.until(async () =>
      (await ada.page({ in: 'inbox' })).some((row) => row.subject === 'Arriving now'),
    );
    // The Inbox's counts are the server's, and change with it.
    await ada.until(async () => {
      const folders = await ada.call<Folder[]>('folders');
      return folders.find((folder) => folder.role === 'inbox')?.unread === 4;
    });
    expect(Date.now() - sent).toBeLessThan(5000);
    expect(elsewhere.hints).toEqual([]);
    for (const device of [...devices, elsewhere]) device.close();
  }, 30_000);

  test('watches the Inbox while any device is open, and checks every few minutes once none is', async () => {
    const watching = () => ada.call<string[]>('watching');
    const [first, second] = [ada.device(), ada.device()];
    await Promise.all([first.opened, second.opened]);
    await ada.until(async () => (await watching()).length > 0);
    expect(await watching()).toEqual(['INBOX']);
    // The alarm comes within the minute, which keeps the Mailroom in memory and its watch alive.
    const open = await ada.call<{ alarm: number }>('wakeNow');
    expect(open.alarm - Date.now()).toBeLessThanOrEqual(60_000);

    const closes = await ada.call<number>('devicesClosed');
    first.close();
    await ada.until(async () => (await ada.call<number>('devicesClosed')) > closes);
    expect(await watching()).toEqual(['INBOX']);
    second.close();
    await ada.until(async () => (await watching()).length === 0);
    await ada.until(
      async () => (await ada.call<{ alarm: number }>('wakeNow')).alarm - Date.now() > 60_000,
    );
    expect((await ada.call<number>('alarmAt')) - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    expect(await watching()).toEqual([]);
  }, 60_000);

  test('moves to a role, and its undo by the pairs it returned restores the lists', async () => {
    const before = await ada.page({ in: 'inbox' });
    const garden = before.find((row) => row.subject === 'Garden')!;
    const [message] = await ada.call<Message[]>('conversation', garden.id);
    const moved = await ada.call<Moved[]>('move', [message], 'archive');
    expect(moved.map(({ from }) => from)).toEqual([refOf(message!)]);
    expect(moved[0]!.to.path).toBe('Archive');
    await ada.until(
      async () => !(await ada.page({ in: 'inbox' })).some((row) => row.id === garden.id),
    );

    for (const { from, to } of moved) {
      await ada.call('move', [to], { account: from.account, path: from.path });
    }
    await ada.until(async () => Bun.deepEquals(await ada.page({ in: 'inbox' }), before));
  }, 30_000);

  test('searches the index as each word is typed', async () => {
    expect((await ada.page({ in: 'search', text: 're lun' })).map((row) => row.subject)).toEqual([
      'Re: Lunch',
    ]);
    expect(await ada.page({ in: 'search', text: 'periwinkle' })).toEqual([]);
  });

  test('finds what only an older message holds on the server, opens it, and leaves the index be', async () => {
    // Once the cache owes nothing for the mail the tests before moved.
    await ada.until(
      async () => (await ada.call<Stored>('stored')).tables.gone_bodies!.length === 0,
    );
    const before = (await ada.call<Stored>('stored')).tables;
    const rows = await ada.page({ in: 'search', text: 'periwinkle', fullText: true });
    expect(rows.map((row) => row.subject)).toEqual(['Old letter']);
    const [message] = await ada.call<Message[]>('conversation', rows[0]!.id);
    expect(message).toMatchObject({ subject: 'Old letter', path: 'Archive' });
    expect((await ada.call<{ text: string }>('body', message)).text).toContain('periwinkle');
    // No sync will report it gone, so the cache owes its body a delete from the start.
    const { tables, bodies } = await ada.call<Stored>('stored');
    const { account, path, uidValidity, uid } = refOf(message!);
    const key = `/${account}/${encodeURIComponent(path)}/${uidValidity}/${uid}`;
    expect(bodies.filter((each) => each.endsWith(key))).toHaveLength(1);
    expect(tables).toEqual({
      ...before,
      gone_bodies: [{ account, path, uid_validity: uidValidity, uid }],
    });
    await ada.call('wakeNow');
    const woken = await ada.call<Stored>('stored');
    expect(woken.bodies.filter((each) => each.endsWith(key))).toEqual([]);
    expect(woken.tables).toEqual(before);

    // A restart forgets what the search found, and the conversation reads as one gone elsewhere.
    await ada.call('restart').catch(() => {});
    expect(await ada.call('conversation', rows[0]!.id)).toEqual([]);
  }, 30_000);

  test('a search within a list matches only its mail, shows each row by it, and names the list again', async () => {
    const folder = (path: string) =>
      ({ in: 'folder', folder: { account: account.id, path } }) as const;
    const [inbox, sent, archive] = [folder('INBOX'), folder('Sent'), folder('Archive')];
    const asked = (text: string, within: SearchedList, fullText = false) =>
      ada.call<Page>('conversations', { in: 'search', text, within, fullText }, 0);
    const shown = async (text: string, within: SearchedList, fullText = false) =>
      (await asked(text, within, fullText)).items.map(
        (row) => (row as ConversationSummary).subject,
      );

    // One conversation, shown by Ada's question within Sent and by its answer within Inbox.
    expect(await shown('lunch', sent)).toEqual(['Lunch']);
    expect(await shown('lunch', inbox)).toEqual(['Re: Lunch']);
    expect(await shown('lunch', { in: 'inbox' })).toEqual(['Re: Lunch']);
    // A page names the list it was asked within even when nothing matches, or nothing could, and
    // a search within none names none.
    expect(await asked('tickets', sent)).toEqual({ items: [], at: 0, total: 0, within: sent });
    expect(await asked('  "* ', { in: 'flagged' })).toEqual({
      items: [],
      at: 0,
      total: 0,
      within: { in: 'flagged' },
    });
    expect(
      await ada.call<Page>('conversations', { in: 'search', text: 'lunch' }, 0),
    ).not.toHaveProperty('within');
    await expect(
      ada.call('conversations', { in: 'search', text: 'lunch', within: { in: 'drafts' } }, 0),
    ).rejects.toThrow('That isn’t a list to search.');

    // The servers are asked only for the list's mail: its folders, or each one's flagged mail.
    const before = (await ada.call<Searched[]>('searchLog')).length;
    expect(await shown('periwinkle', archive, true)).toEqual(['Old letter']);
    expect(await asked('periwinkle', inbox, true)).toEqual({
      items: [],
      at: 0,
      total: 0,
      within: inbox,
    });
    expect(await shown('periwinkle', { in: 'inbox' }, true)).toEqual([]);
    expect(await shown('periwinkle', { in: 'flagged' }, true)).toEqual([]);
    const log = (await ada.call<Searched[]>('searchLog')).slice(before);
    expect(log.slice(0, 3)).toEqual([
      { path: 'Archive', text: 'periwinkle' },
      { path: 'INBOX', text: 'periwinkle' },
      { path: 'INBOX', text: 'periwinkle' },
    ]);
    const folders = (await ada.call<Folder[]>('folders')).map(({ path }) => path).toSorted();
    expect(log.slice(3).toSorted((a, b) => a.path.localeCompare(b.path))).toEqual(
      folders.map((path) => ({ path, text: 'periwinkle', only: { flagged: true } })),
    );
  }, 30_000);

  /** Has Ada's Mailroom check every folder, as a device opening does. */
  const checkNow = async () => {
    const device = ada.device();
    await device.opened;
    device.close();
  };

  /** The message with this subject, as the index holds it. */
  const held = async (subject: string) => {
    const row = (await ada.page({ in: 'search', text: subject })).find(
      (found) => found.subject === subject,
    );
    const messages = await ada.call<Message[]>('conversation', row!.id);
    return refOf(messages.find((message) => message.subject === subject)!);
  };

  test('marks a message as having attachments exactly when its Body lists a file that isn’t inline', async () => {
    const text = ['Content-Type: text/plain; charset=utf-8', '', 'Have a look.'];
    const html = [
      'Content-Type: text/html',
      '',
      '<p>Have a look.</p><img src="cid:pic@example.com">',
    ];
    const picture = (...headers: string[]) => [
      'Content-Type: image/png; name="pic.png"',
      ...headers,
      'Content-Transfer-Encoding: base64',
      '',
      LOGO.toBase64(),
    ];
    const id = 'Content-ID: <pic@example.com>';
    const plan = [
      'Content-Type: application/pdf; name="plan.pdf"',
      'Content-Disposition: attachment; filename="plan.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      btoa('%PDF-1.4 a plan'),
    ];
    const invitation = [
      'Content-Type: text/calendar; method=REQUEST; name="invite.ics"',
      '',
      'BEGIN:VCALENDAR',
    ];
    const forwarded = (...parts: string[][]) => [
      'Content-Type: message/rfc822',
      '',
      'From: Bo <bo@example.com>',
      'Subject: Inside',
      'MIME-Version: 1.0',
      ...multipart('mixed', ...parts),
    ];
    // Each message's body, and the files its Body lists, by whether each is inline.
    const cases: Record<string, [mime: string[], files: [name: string, inline: boolean][]]> = {
      'A logo its HTML shows': [
        multipart('related', html, picture(id, 'Content-Disposition: inline')),
        [['pic.png', true]],
      ],
      'A logo with no disposition': [multipart('related', html, picture(id)), [['pic.png', true]]],
      'A picture attached': [
        multipart('mixed', text, picture(id, 'Content-Disposition: attachment')),
        [['pic.png', false]],
      ],
      'A picture beside the HTML': [
        multipart('mixed', html, picture(id, 'Content-Disposition: inline')),
        [['pic.png', false]],
      ],
      'A related picture attached': [
        multipart('related', html, picture(id, 'Content-Disposition: attachment')),
        [['pic.png', false]],
      ],
      'A related picture with no id': [multipart('related', html, picture()), [['pic.png', false]]],
      'A plan': [multipart('mixed', text, plan), [['plan.pdf', false]]],
      'An invitation': [multipart('alternative', text, invitation), [['invite.ics', false]]],
      'A note forwarded inline': [multipart('mixed', text, forwarded(text)), []],
      'A plan forwarded inline': [
        multipart('mixed', text, forwarded(text, plan)),
        [['plan.pdf', false]],
      ],
    };
    await overImap(alice, async (client) => {
      await client.mailboxCreate('Files');
      for (const [subject, [mime]] of Object.entries(cases)) {
        const id = subject.toLowerCase().replace(/\W+/g, '-');
        await client.append('Files', message({ id, subject, mime, minutesAgo: 5 }));
      }
    });
    await checkNow();
    const folder = { in: 'folder', folder: { account: account.id, path: 'Files' } } as const;
    await ada.until(async () => (await ada.page(folder)).length === Object.keys(cases).length);

    for (const row of await ada.page(folder)) {
      const [arrived] = await ada.call<Message[]>('conversation', row.id);
      const { attachments } = await ada.call<Body>('body', arrived);
      expect({
        subject: row.subject,
        files: attachments.map(({ name, inline }) => [name, inline]),
        hasAttachments: arrived!.hasAttachments,
      }).toEqual({
        subject: row.subject,
        files: cases[row.subject]![1],
        hasAttachments: cases[row.subject]![1].some(([, inline]) => !inline),
      });
    }

    await overImap(alice, (client) => client.mailboxDelete('Files'));
    await checkNow();
    await ada.until(
      async () => !(await ada.call<Folder[]>('folders')).some(({ path }) => path === 'Files'),
    );
  }, 60_000);

  describe('triage, as the browser sends it, on the server', () => {
    /** Undoes moves as the browser does, each back to its folder. */
    const undo = (moved: Moved[]) =>
      Promise.all(
        moved.map(({ from, to }) =>
          ada.call('move', [to], { account: from.account, path: from.path }),
        ),
      );

    test('moves to a folder of the account, and deletes a search hit from Archive', async () => {
      await ada.call('createFolder', { account: account.id, path: 'Receipts' });
      const garden = await held('Garden');
      const moved = await ada.call<Moved[]>('move', [garden], {
        account: account.id,
        path: 'Receipts',
      });
      expect(await onServer('Receipts')).toContain('<garden@example.com>');
      await undo(moved);
      expect(await onServer('INBOX')).toContain('<garden@example.com>');

      // Found only by the server's own search, outside the index.
      const [row] = await ada.page({ in: 'search', text: 'periwinkle', fullText: true });
      const [old] = await ada.call<Message[]>('conversation', row!.id);
      const deleted = await ada.call<Moved[]>('move', [refOf(old!)], 'trash');
      expect(await onServer('Trash')).toContain('<old@example.com>');
      await undo(deleted);
      expect(await onServer('Archive')).toContain('<old@example.com>');

      await ada.call('deleteFolder', { account: account.id, path: 'Receipts' });
      // Settled, so the next test hears only of its own changes.
      await ada.until(async () =>
        (await ada.call<Folder[]>('folders')).every(({ path }) => path !== 'Receipts'),
      );
    }, 30_000);

    test('renames a folder again, or deletes it, before the index has seen its new name', async () => {
      const at = (path: string) => ({ account: account.id, path });
      await ada.call('createFolder', at('Bills'));
      await ada.call('createFolder', at('Bills/Water'));
      await overImap(alice, (client) =>
        client.append(
          'Bills/Water',
          message({ id: 'meter', subject: 'Meter reading', minutesAgo: 5 }),
        ),
      );
      await ada.call('createFolder', at('Scratch'));
      await ada.until(async () =>
        (await ada.call<Folder[]>('folders')).some(({ path }) => path === 'Scratch'),
      );
      await ada.until(
        async () => (await ada.page({ in: 'folder', folder: at('Bills/Water') })).length === 1,
      );
      await ada.call('holdWakes');
      try {
        await ada.call('renameFolder', at('Bills'), 'Utilities');
        await ada.call('renameFolder', at('Utilities'), 'Paid');
        await ada.call('renameFolder', at('Scratch'), 'Scratch 2026');
        await ada.call('deleteFolder', at('Scratch 2026'));
        expect(
          (await foldersOnServer()).filter((path) => /^(Bills|Utilities|Paid|Scratch)/.test(path)),
        ).toEqual(['Paid', 'Paid/Water']);
      } finally {
        await ada.call('releaseWakes');
      }
      await ada.until(async () => {
        const paths = (await ada.call<Folder[]>('folders')).map(({ path }) => path);
        return (
          paths.includes('Paid/Water') &&
          !paths.some((path) => /^(Bills|Utilities|Scratch)/.test(path))
        );
      });
      // The message moved with its folder, so the index kept it rather than fetching it again.
      expect(
        (await ada.page({ in: 'folder', folder: at('Paid/Water') })).map(({ subject }) => subject),
      ).toEqual(['Meter reading']);
      await ada.call('deleteFolder', at('Paid'));
      // Settled, so the next test hears only of its own changes.
      await ada.until(async () =>
        (await ada.call<Folder[]>('folders')).every(({ path }) => !path.startsWith('Paid')),
      );
    }, 60_000);

    test('creates, renames and deletes nested folders, and every open browser hears of each', async () => {
      const elsewhere = ada.device();
      await elsewhere.opened;
      const folders = () => ada.call<Folder[]>('folders');
      const paths = async () => (await folders()).map(({ path }) => path);
      /** Runs a command, and resolves once the other browser has heard the folders changed. */
      const heard = async (command: () => Promise<unknown>) => {
        const hint = elsewhere.next((hint) => hint.changed === 'folders');
        await command();
        await hint;
      };
      const at = (path: string) => ({ account: account.id, path });

      await heard(() => ada.call('createFolder', at('Trips')));
      await heard(() => ada.call('createFolder', at('Trips/Japan')));
      expect((await folders()).find(({ path }) => path === 'Trips/Japan')).toMatchObject({
        name: 'Japan',
        parent: 'Trips',
        delimiter: '/',
      });
      await expect(ada.call('createFolder', at('Trips/japan'))).rejects.toThrow(
        'There’s already a folder called “japan” here.',
      );
      await expect(ada.call('createFolder', at('Nowhere/Japan'))).rejects.toThrow(
        'A folder’s name can’t hold “/”.',
      );

      // A message in Trips/Japan, which a check finds, as opening a browser asks for.
      await overImap(alice, (client) =>
        client.append('Trips/Japan', message({ id: 'ryokan', subject: 'Ryokan', minutesAgo: 10 })),
      );
      await checkNow();
      await ada.until(async () => (await ada.page({ in: 'search', text: 'ryokan' })).length === 1);
      const [before] = (await ada.page({ in: 'folder', folder: at('Trips/Japan') })).map(
        (row) => row.id,
      );
      const [kept] = await ada.call<Message[]>('conversation', before!);

      // A rename keeps a folder in its parent, and never touches one with a role.
      await expect(ada.call('renameFolder', at('Trips/Japan'), 'Japan')).rejects.toThrow(
        'A rename keeps a folder where it is.',
      );
      await expect(ada.call('renameFolder', at('Archive'), 'Old')).rejects.toThrow(
        'The account’s own folders, such as Inbox and Archive, stay as they are.',
      );

      // Renamed, the message moves to its new path at the same UID, and nothing downloads it again.
      const synced = (await ada.call<Synced[]>('syncLog')).length;
      await heard(() => ada.call('renameFolder', at('Trips'), 'Travel'));
      expect((await foldersOnServer()).filter((path) => /^(Trips|Travel)/.test(path))).toEqual([
        'Travel',
        'Travel/Japan',
      ]);
      await ada.until(async () =>
        (await ada.call<Synced[]>('syncLog'))
          .slice(synced)
          .some(({ path }) => path === 'Travel/Japan'),
      );
      expect(await paths()).not.toContain('Trips/Japan');
      const [row] = await ada.page({ in: 'folder', folder: at('Travel/Japan') });
      const [moved] = await ada.call<Message[]>('conversation', row!.id);
      expect(moved).toMatchObject({
        path: 'Travel/Japan',
        uid: kept!.uid,
        uidValidity: kept!.uidValidity,
      });
      const downloads = (await ada.call<Synced[]>('syncLog'))
        .slice(synced)
        .filter(({ path }) => path.startsWith('Travel'));
      expect(downloads.reduce((sum, { messages }) => sum + messages, 0)).toBe(0);

      // Deleted, the folder goes with the one inside it, and the index forgets their mail at once.
      await heard(() => ada.call('deleteFolder', at('Travel')));
      expect((await foldersOnServer()).filter((path) => path.startsWith('Travel'))).toEqual([]);
      expect((await paths()).filter((path) => path.startsWith('Travel'))).toEqual([]);
      expect(await ada.page({ in: 'search', text: 'ryokan' })).toEqual([]);
      expect(await ada.call('conversation', row!.id)).toEqual([]);
      const { tables } = await ada.call<Stored>('stored');
      expect(tables.messages!.filter(({ path }) => String(path).startsWith('Travel'))).toEqual([]);
      expect(tables.search!.filter(({ subject }) => String(subject).includes('Ryokan'))).toEqual(
        [],
      );
      expect(tables.conversations!.filter(({ id }) => id === row!.id)).toEqual([]);
      expect(tables.placements!.filter(({ conversation }) => conversation === row!.id)).toEqual([]);
      elsewhere.close();
    }, 60_000);

    test('a move the server refuses rejects with what the server said', async () => {
      const garden = await held('Garden');
      // Another client deleted this folder a moment ago, as far as the browser knows.
      const refused = ada.call('move', [garden], { account: account.id, path: 'Gone' });
      await expect(refused).rejects.toThrow(/doesn't exist/i);
      expect(await onServer('INBOX')).toContain('<garden@example.com>');
    });
  });

  describe('drafts, as the composer saves them, on the server', () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const draft = (change: Record<string, unknown>) => ({
      account: account.id,
      to: [{ name: 'Bob', email: bob.email }],
      cc: [],
      bcc: [],
      subject: 'Plans',
      markdown: 'Thursday works.\n',
      attachments: [],
      ...change,
    });
    const notes = () => new File(['Bring a jacket.'], 'notes.txt', { type: 'text/plain' });
    /** What a draft on the server answers, by its own headers. */
    const answered = async (saved: MessageRef) => {
      const { inReplyTo, references } = await PostalMime.parse((await draftOnServer(saved)).source);
      return { inReplyTo, references };
    };
    /** The message with this subject, once a check, as a device opening makes, has indexed it. */
    const checked = async (subject: string) => {
      await checkNow();
      await ada.until(async () =>
        (await ada.page({ in: 'search', text: subject })).some((row) => row.subject === subject),
      );
      return held(subject);
    };
    /** Once the wakes after a save have discarded every draft it replaced. */
    const discarded = () =>
      ada.until(async () => {
        const { tables } = await ada.call<Stored>('stored');
        return tables.replaced_drafts!.length === 0;
      });
    const isOnServer = (ref: MessageRef) =>
      draftOnServer(ref).then(
        () => true,
        () => false,
      );

    test('writes the Markdown, a pasted image and a file as one message in Drafts, joined to its reply', async () => {
      const lunch = await held('Re: Lunch');
      const markdown =
        'Thursday works,  \n**café** at noon 🙂\n\n![chart](cid:chart@trailmix.invalid)\n';
      const saved = await ada.save(
        draft({
          subject: 'Re: Lunch',
          markdown,
          inReplyTo: lunch,
          attachments: [
            {
              file: new File([png], 'chart.png', { type: 'image/png' }),
              contentId: 'chart@trailmix.invalid',
            },
            { file: notes() },
          ],
        }),
      );
      expect(saved).toMatchObject({ account: account.id, path: 'Drafts' });

      const { flags, source } = await draftOnServer(saved);
      expect(flags).toContain('\\Draft');
      const written = await PostalMime.parse(source);
      expect(written).toMatchObject({
        from: { name: 'Alice Liddell', address: alice.email },
        to: [{ name: 'Bob', address: bob.email }],
        subject: 'Re: Lunch',
        inReplyTo: '<lunch-reply@example.com>',
        references: '<lunch@example.com> <lunch-reply@example.com>',
      });
      expect(written.messageId).toMatch(/^<[\w-]+@trailmix\.test>$/);
      expect(written.html).toContain('src="cid:chart@trailmix.invalid"');
      // Its plain text is the Markdown exactly as typed, which is how the composer reopens it.
      expect(written.text).toBe(markdown);
      expect(written.html).toContain('<strong>café</strong>');
      expect(
        written.attachments.map((part) => ({
          name: part.filename,
          type: part.mimeType,
          disposition: part.disposition,
          contentId: part.contentId,
          content: [...new Uint8Array(part.content as ArrayBuffer)],
        })),
      ).toEqual([
        {
          name: 'chart.png',
          type: 'image/png',
          disposition: 'inline',
          contentId: '<chart@trailmix.invalid>',
          content: [...png],
        },
        {
          name: 'notes.txt',
          type: 'text/plain',
          disposition: 'attachment',
          contentId: undefined,
          content: [...new TextEncoder().encode('Bring a jacket.')],
        },
      ]);

      // Once sync reads Drafts, the reply waits under its conversation.
      const [thread] = (await ada.page({ in: 'inbox' })).filter(
        (row) => row.subject === 'Re: Lunch',
      );
      await ada.until(async () =>
        (await ada.call<Message[]>('conversation', thread!.id)).some(
          (message) => refOf(message).uid === saved.uid && message.path === 'Drafts',
        ),
      );
      await ada.call('move', [saved], 'trash');
    }, 30_000);

    test('each save replaces the last and carries its attachments over without their bytes', async () => {
      const first = await ada.save(draft({ attachments: [{ file: notes() }] }));
      // Saved a moment ago and not yet in the index, it answers what it holds all the same, as it
      // wrote it, without waiting on the server behind the sync the save owes.
      const [held] = (await ada.call<Body>('body', first)).attachments;
      expect(held).toMatchObject({ name: 'notes.txt' });
      expect(await ada.call<MessageRef[]>('fetchLog')).not.toContainEqual(first);

      const second = await ada.save(
        draft({
          markdown: 'Thursday works, see the notes.\n',
          attachments: [{ in: first, id: held!.id }],
        }),
        first,
      );
      // The save answers once the new version is filed, and the wake it owes discards the old one.
      await discarded();
      await expect(draftOnServer(first)).rejects.toThrow(/isn’t in Drafts/);
      const written = await PostalMime.parse((await draftOnServer(second)).source);
      expect(written.text).toContain('see the notes.');
      expect(
        written.attachments.map((part) => [
          part.filename,
          new TextDecoder().decode(part.content as ArrayBuffer),
        ]),
      ).toEqual([['notes.txt', 'Bring a jacket.']]);
      // The replaced draft's bytes leave the body cache with it, and the newest's stay.
      await ada.until(async () => {
        const { bodies } = await ada.call<Stored>('stored');
        const drafts = bodies.filter((key) => key.includes('/Drafts/'));
        return drafts.length === 1 && drafts[0]!.endsWith(`/${second.uidValidity}/${second.uid}`);
      });

      await ada.until(async () => {
        const rows = await ada.page({ in: 'drafts' });
        return rows.length === 1 && rows[0]!.subject === 'Plans';
      });
      const [row] = await ada.page({ in: 'drafts' });
      const [message] = await ada.call<Message[]>('conversation', row!.id);
      expect(refOf(message!)).toEqual(second);
      await ada.call('move', [second], 'trash');
    }, 30_000);

    test('a restart before the wake leaves a replaced draft owed, and the next wake discards it before its sync', async () => {
      const first = await ada.save(draft({ subject: 'Owed' }));
      await ada.until(async () => (await ada.page({ in: 'drafts' })).length === 1);

      // The save answers with both versions on the server, and storage owes the old one a discard.
      await ada.call('holdWakes');
      const second = await ada.save(
        draft({ subject: 'Owed', markdown: 'Thursday works, still.\n' }),
        first,
      );
      expect(await isOnServer(first)).toBe(true);
      expect(await isOnServer(second)).toBe(true);
      await ada.call('restart').catch(() => {});

      // A device opening wakes the new instance, which remembers nothing the last one owed in memory.
      await checkNow();
      await discarded();
      expect(await isOnServer(first)).toBe(false);
      await ada.until(async () => {
        const rows = await ada.page({ in: 'drafts' });
        if (rows.length !== 1) return false;
        const messages = await ada.call<Message[]>('conversation', rows[0]!.id);
        return messages.length === 1 && Bun.deepEquals(refOf(messages[0]!), second);
      });
      await ada.call('move', [second], 'trash');
    }, 30_000);

    test('a draft answering mail the index never held keeps what it answers through every save', async () => {
      // Written in another client, in answer to mail older than the index keeps.
      const subject = 'Re: Before the window';
      const thread = {
        inReplyTo: '<before-window@example.com>',
        references: '<first-ever@example.com> <before-window@example.com>',
      };
      await overImap(alice, (client) =>
        client.append(
          'Drafts',
          message({
            id: 'elsewhere',
            subject,
            minutesAgo: 5,
            from: alice.email,
            to: bob.email,
            inReplyTo: 'before-window',
            headers: [`References: ${thread.references}`],
          }),
          ['\\Draft', '\\Seen'],
        ),
      );
      const reopened = await checked(subject);

      // The composer names no parent, since the conversation holds none.
      const first = await ada.save(draft({ subject, markdown: 'Not this time.\n' }), reopened);
      expect(await answered(first)).toEqual(thread);
      const second = await ada.save(draft({ subject, markdown: 'Not this time, sorry.\n' }), first);
      expect(await answered(second)).toEqual(thread);
      await ada.call('move', [second], 'trash');
    }, 30_000);

    test('a reply whose parent goes between two saves saves on, answering it, and only a first save refuses', async () => {
      await overImap(alice, (client) =>
        client.append('INBOX', message({ id: 'picnic', subject: 'Picnic', minutesAgo: 5 })),
      );
      const picnic = await checked('Picnic');
      const reply = (markdown: string) =>
        draft({ subject: 'Re: Picnic', markdown, inReplyTo: picnic });
      const first = await ada.save(reply('Count me in.\n'));
      await ada.call('move', [picnic], 'trash');
      await ada.until(() =>
        ada.call('body', picnic).then(
          () => false,
          (error: Error) => /no longer in this mailbox/.test(error.message),
        ),
      );

      // The composer still names the parent it began with.
      const second = await ada.save(reply('Count me in, rain or shine.\n'), first);
      expect(await answered(second)).toEqual({
        inReplyTo: '<picnic@example.com>',
        references: '<picnic@example.com>',
      });
      await expect(ada.save(reply('Me too.\n'))).rejects.toThrow(/replies to is gone/);
      await ada.call('move', [second], 'trash');
    }, 30_000);

    /** Mail from Ada whose HTML shows its logo, as a forward's original. */
    const forwardable = async (id: string, subject: string) => {
      await overImap(alice, (client) =>
        client.append(
          'INBOX',
          message({
            id,
            subject,
            minutesAgo: 5,
            text: `${subject} at noon.`,
            html: `<p>${subject} at <b>noon</b>.</p><img src="cid:logo@example.com" alt="">`,
            logo: true,
          }),
        ),
      );
      return checked(subject);
    };

    test('a forward’s first save writes the original under the note, with the images it shows, and threads to it', async () => {
      const kites = await forwardable('kites', 'Kites');
      const saved = await ada.save(
        draft({ subject: 'Fwd: Kites', markdown: 'Worth a look.\n', forwards: kites }),
      );

      const written = await PostalMime.parse((await draftOnServer(saved)).source);
      expect(written).toMatchObject({
        inReplyTo: '<kites@example.com>',
        references: '<kites@example.com>',
      });
      const forwarded = written.headers.find(({ key }) => key === 'x-forwarded-message-id');
      expect(forwarded?.value).toBe('<kites@example.com>');
      expect(written.text).toStartWith('Worth a look.\n');
      expect(written.text).toContain('Kites at noon.');
      const html = written.html!;
      expect(html.indexOf('Worth a look.')).toBeGreaterThan(-1);
      expect(html.indexOf('Kites at <b>noon</b>.')).toBeGreaterThan(html.indexOf('Worth a look.'));
      // The logo travels with the HTML that shows it, never as a file of its own.
      const [logo, ...files] = written.attachments;
      expect(files).toEqual([]);
      expect(logo).toMatchObject({ mimeType: 'image/png', disposition: 'inline', related: true });
      expect(new Uint8Array(logo!.content as ArrayBuffer)).toEqual(LOGO);
      expect(html).toContain(`src="cid:${logo!.contentId!.slice(1, -1)}"`);
      await ada.call('move', [saved], 'trash');
    }, 30_000);

    test('a forward saves on from the draft it replaces once its original is gone, and only a first save refuses', async () => {
      const regatta = await forwardable('regatta', 'Regatta');
      const forward = (markdown: string) =>
        draft({ subject: 'Fwd: Regatta', markdown, forwards: regatta });
      const first = await ada.save(forward('Worth a look.\n'));
      const before = await PostalMime.parse((await draftOnServer(first)).source);
      await ada.call('move', [regatta], 'trash');
      // Its bytes leave the body cache too, so nothing but the draft could still hold the forward.
      await ada.until(() =>
        ada.call('body', regatta).then(
          () => false,
          (error: Error) => /no longer in this mailbox/.test(error.message),
        ),
      );

      // The composer still names the original it began with.
      const second = await ada.save(forward('Worth a look, rain or shine.\n'), first);
      const after = await PostalMime.parse((await draftOnServer(second)).source);
      /** What a draft holds after its note: the forward, exactly as the first save wrote it. */
      const below = (written: string | undefined, note: string) =>
        written!.slice(written!.indexOf(note) + note.length);
      expect(below(before.html, 'Worth a look.')).toContain('Regatta at <b>noon</b>.');
      expect(below(after.html, 'rain or shine.')).toBe(below(before.html, 'Worth a look.'));
      expect(below(after.text, 'rain or shine.')).toBe(below(before.text, 'Worth a look.'));
      const kept = ({ headers, inReplyTo, references, attachments }: typeof before) => ({
        forwards: headers.find(({ key }) => key === 'x-forwarded-message-id')?.value,
        inReplyTo,
        references,
        attachments: attachments.map(({ contentId, content }) => ({
          contentId,
          content: [...new Uint8Array(content as ArrayBuffer)],
        })),
      });
      expect(kept(after)).toEqual(kept(before));
      expect(kept(after).attachments).toHaveLength(1);

      await expect(ada.save(forward('Worth a look.\n'))).rejects.toThrow(/forwards is gone/);
      await ada.call('move', [second], 'trash');
    }, 30_000);

    test('writes From with the name the account was last given, or the address alone', async () => {
      const from = async () => {
        const saved = await ada.save(draft({}));
        const written = await PostalMime.parse((await draftOnServer(saved)).source);
        await ada.call('move', [saved], 'trash');
        return written.from;
      };
      await ada.call('updateAccount', account.id, { fromName: 'Liddell, Alice' });
      expect(await from()).toEqual({ name: 'Liddell, Alice', address: alice.email });
      await ada.call('updateAccount', account.id, { name: 'Alice at home' });
      expect(await from()).toEqual({ name: 'Liddell, Alice', address: alice.email });

      await ada.call('updateAccount', account.id, { fromName: '' });
      expect(await from()).toEqual({ name: '', address: alice.email });
      expect((await ada.call<Account[]>('accounts'))[0]).not.toContainKey('fromName');
      await ada.call('updateAccount', account.id, { name: 'Alice', fromName: 'Alice Liddell' });
    }, 30_000);

    test('a draft replaces only a draft of its own account', async () => {
      const lunch = await held('Re: Lunch');
      await expect(ada.save(draft({}), { ...lunch, account: 'elsewhere' })).rejects.toThrow(
        /only a draft of the account/,
      );
      const saved = await ada.save(draft({}), lunch);
      await discarded();
      expect(await onServer('INBOX')).toContain('<lunch-reply@example.com>');
      // Nor does it take what a message it doesn't replace answers.
      expect(await answered(saved)).toEqual({ inReplyTo: undefined, references: undefined });
      await ada.call('move', [saved], 'trash');
    }, 30_000);

    test('a save’s time on its mail server is its own, whatever call overlaps it', async () => {
      const answer = (name: string, args: unknown[]) =>
        ada.call<Answered>('answer', { name, args }, Date.now());
      await ada.call('holdDrafts');
      const saving = answer('saveDraft', [draft({}), null, crypto.randomUUID(), false]);
      await ada.until(async () => (await ada.call<number>('draftsHeld')) === 1);
      // A call that starts and ends while the save waits shows none of the save's time.
      expect((await answer('accounts', [])).spent).toEqual([]);
      await ada.call('letDraftsFile');
      const saved = await saving;
      expect(saved.spent.map(({ name }) => name)).toContain('imap');
      await ada.call('move', [saved.value], 'trash');
    }, 30_000);
  });

  describe('the body cache, as sync reports mail gone', () => {
    const stored = () => ada.call<Stored>('stored');
    /** Whether the cache holds a message's body. */
    const cached = async ({ account, path, uidValidity, uid }: MessageRef) => {
      const tail = `/${account}/${encodeURIComponent(path)}/${uidValidity}/${uid}`;
      return (await stored()).bodies.some((key) => key.endsWith(tail));
    };
    /** Whether the cache owes a message's body a delete. */
    const owed = async (ref: MessageRef) =>
      (await stored()).tables.gone_bodies!.some((row) =>
        Bun.deepEquals(row, {
          account: ref.account,
          path: ref.path,
          uid_validity: ref.uidValidity,
          uid: ref.uid,
        }),
      );
    /** Resolves once the cache has let a message's body go, and the message opens as gone. */
    const letGo = async (ref: MessageRef) => {
      await ada.until(async () => !(await cached(ref)));
      await expect(ada.call('body', ref)).rejects.toThrow(
        'That message is no longer in this mailbox.',
      );
    };
    /** The message with this subject in a folder, as the index holds it there now. */
    const heldIn = async (path: string, subject: string) => {
      const rows = await ada.page({ in: 'folder', folder: { account: account.id, path } });
      const row = rows.find((each) => each.subject === subject);
      const messages = row ? await ada.call<Message[]>('conversation', row.id) : [];
      const message = messages.find((each) => each.path === path && each.subject === subject);
      return message && refOf(message);
    };
    /** The message with this subject in a folder, once the index holds it there by a ref other than `was`. */
    const indexed = async (path: string, subject: string, was?: MessageRef) => {
      let found: MessageRef | undefined;
      await ada.until(async () => {
        found = await heldIn(path, subject);
        return found !== undefined && !Bun.deepEquals(found, was);
      });
      return found!;
    };
    /** A folder of Alice's on the server holding one message, once the index holds it. */
    const folderWith = async (path: string, subject: string) => {
      await overImap(alice, async (client) => {
        await client.mailboxCreate(path);
        await client.append(path, message({ id: subject.toLowerCase(), subject, minutesAgo: 5 }));
      });
      await checkNow();
      return indexed(path, subject);
    };
    /** Deletes a folder of Alice's on the server, once the index no longer lists it. */
    const dropFolder = async (path: string) => {
      await overImap(alice, (client) => client.mailboxDelete(path));
      await checkNow();
      await ada.until(
        async () => !(await ada.call<Folder[]>('folders')).some((folder) => folder.path === path),
      );
    };
    /** Expunges a message in another client. */
    const expungeElsewhere = (ref: MessageRef) =>
      inFolder(alice, ref.path, (client) => client.messageDelete(String(ref.uid), { uid: true }));

    test('lets a body go once its message is deleted, moved or expunged elsewhere, and fetches a moved one again where it lands', async () => {
      const ids = ['deleted', 'moved', 'expunged'];
      await overImap(alice, async (client) => {
        for (const id of ids)
          await client.append(
            'INBOX',
            message({ id: `cache-${id}`, subject: `Cache ${id}`, minutesAgo: 3 }),
          );
      });
      await checkNow();
      const [deleted, moved, expunged] = await Promise.all(
        ids.map((id) => indexed('INBOX', `Cache ${id}`)),
      );
      for (const ref of [deleted!, moved!, expunged!]) {
        await ada.call('body', ref);
        expect(await cached(ref)).toBe(true);
      }

      await ada.call('move', [deleted], 'trash');
      const [archived] = await ada.call<Moved[]>('move', [moved], 'archive');
      const landed = archived!.to;
      await expungeElsewhere(expunged!);
      await checkNow();
      for (const ref of [deleted!, moved!, expunged!]) await letGo(ref);

      // The moved message's body comes from the server again, the first time it opens where it landed.
      expect(await indexed('Archive', 'Cache moved')).toEqual(landed);
      expect(await cached(landed)).toBe(false);
      expect((await ada.call<Body>('body', landed)).text).toContain('This is Cache moved.');
      expect(await cached(landed)).toBe(true);
    }, 60_000);

    test('lets a folder’s bodies go when it starts over, and when the server no longer lists it', async () => {
      const before = await folderWith('Keepsakes', 'Keepsake');
      await ada.call('body', before);

      await resetUidValidity(alice.email, 'Keepsakes');
      await checkNow();
      const after = await indexed('Keepsakes', 'Keepsake', before);
      expect(after.uidValidity).not.toBe(before.uidValidity);
      await letGo(before);
      expect(await cached(after)).toBe(false);
      await ada.call('body', after);
      expect(await cached(after)).toBe(true);

      await dropFolder('Keepsakes');
      await letGo(after);
    }, 60_000);

    test('lets a body go whose message a folder read again no longer holds', async () => {
      const ref = await folderWith('Leftovers', 'Leftover');
      await ada.call('body', ref);
      // Expunged elsewhere while nothing syncs, then every folder is read again from a cold start.
      await ada.call('holdWakes');
      await expungeElsewhere(ref);
      await ada.call('rereadAsUpgraded').catch(() => {});
      await checkNow();
      await letGo(ref);
      await dropFolder('Leftovers');
    }, 60_000);

    test('lets a body go after a restart that came first, and owes nothing when its going is reported again', async () => {
      const ref = await folderWith('Replays', 'Replayed');
      await ada.call('body', ref);
      const cursor = await ada.call<string>('cursorOf', account.id, 'Replays');

      // Its going lands in the index, and the instance ends before the wake can let the body go.
      await ada.call('holdBodies', true);
      await expungeElsewhere(ref);
      await checkNow();
      await ada.until(async () => (await heldIn('Replays', 'Replayed')) === undefined);
      expect(await cached(ref)).toBe(true);
      expect(await owed(ref)).toBe(true);
      await ada.call('restart').catch(() => {});
      await checkNow();
      await letGo(ref);
      expect(await owed(ref)).toBe(false);

      // The same going, folded again from where the folder's sync stood before it.
      await ada.call('holdBodies', true);
      try {
        await ada.call('rewind', account.id, 'Replays', cursor);
        await checkNow();
        await ada.until(async () => (await ada.call('cursorOf', account.id, 'Replays')) !== cursor);
        expect(await owed(ref)).toBe(false);
      } finally {
        await ada.call('holdBodies', false);
      }
      await dropFolder('Replays');
    }, 60_000);

    test('sweeps once, a page at a time, for every body an earlier release kept that the index doesn’t hold', async () => {
      const kept = await folderWith('Sweepings', 'Kept');
      await ada.call('body', kept);
      // Bodies a release that never let one go could have kept: of a message gone from a folder still
      // here, of a folder gone, and of an account removed, which sorts after every other key.
      const left = [
        `${account.id}/Sweepings/${kept.uidValidity}/${kept.uid + 1}`,
        `${account.id}/${encodeURIComponent('Gone folder')}/1/1`,
        `removed-account/INBOX/1/1`,
      ];

      await ada.call('cachedAsBefore', left);
      await checkNow();
      await ada.until(async () => (await stored()).tables.body_sweep!.length === 0);

      const { bodies } = await stored();
      for (const key of left) expect(bodies.some((body) => body.endsWith(`/${key}`))).toBe(false);
      expect(await cached(kept)).toBe(true);
      await dropFolder('Sweepings');
    }, 60_000);
  });

  test('another member reaches none of it', async () => {
    const [row] = await ada.page({ in: 'inbox' });
    const [message] = await ada.call<Message[]>('conversation', row!.id);
    expect(await bea.call('accounts')).toEqual([]);
    expect(await bea.call('folders')).toEqual([]);
    expect(await bea.page({ in: 'inbox' })).toEqual([]);
    expect(await bea.call('conversation', row!.id)).toEqual([]);
    await expect(bea.call('body', message)).rejects.toThrow();
    expect(await bea.call('removeAccount', account.id)).toBeNull();
    expect(await ada.call('accounts')).toHaveLength(1);
  });

  test('rebuilds the same lists after its index and body cache are erased', async () => {
    const before = await ada.snapshot();
    const [message] = await ada.call<Message[]>('conversation', before.inbox[0]!.id);
    const body = await ada.call('body', message);
    expect((await ada.call<Stored>('stored')).bodies.length).toBeGreaterThan(0);

    await ada.call('eraseIndex');
    expect(await ada.page({ in: 'inbox' })).toEqual([]);
    expect((await ada.call<Stored>('stored')).bodies).toEqual([]);

    const device = ada.device();
    await device.opened;
    await ada.until(async () => Bun.deepEquals(await ada.snapshot(), before));
    expect(await ada.call('body', message)).toEqual(body);
    device.close();
  }, 60_000);

  test('removing an account erases its index, cached bodies and credentials', async () => {
    const [row] = await ada.page({ in: 'inbox' });
    await ada.call('body', (await ada.call<Message[]>('conversation', row!.id))[0]);
    await ada.call('removeAccount', account.id);
    // Only when the member last opened it remains, since they are still here: no word of mail.
    expect(await leftOf(ada, 'opened')).toEqual({ tables: [], bodies: [] });
    const { tables } = await ada.call<Stored>('stored');
    expect(JSON.stringify(tables).toLowerCase()).not.toMatch(/garden|tickets|lunch|park|alice|bob/);
  });

  test('erasing everything leaves no table, body, alarm, send or secret, and a fresh start holds nothing', async () => {
    const cam = member('cam', () => worker);
    const device = cam.device();
    await device.opened;
    const added = await cam.call<Account>('addAccount', setup);
    await cam.until(async () => (await cam.page({ in: 'inbox' })).length > 0);
    const [row] = await cam.page({ in: 'inbox' });
    await cam.call('body', (await cam.call<Message[]>('conversation', row!.id))[0]);
    // A send for tomorrow, so the Outbox holds it and the alarm waits for it.
    const saved = await cam.save(draftIn(added.id, 'Never sent'));
    await cam.send(saved, new Date(Date.now() + DAY).toISOString());
    expect(await cam.call('outbox')).toHaveLength(1);
    expect(await cam.call('alarmAt')).not.toBeNull();
    expect((await cam.call<Stored>('stored')).bodies).not.toEqual([]);

    const erased = device.next((hint) => hint.changed === 'everything');
    await cam.call('eraseEverything');
    await erased;
    expect(await leftOf(cam)).toEqual({ tables: [], bodies: [] });
    expect(JSON.stringify(await cam.call('stored'))).not.toContain(alice.password);
    expect(await cam.call('alarmAt')).toBeNull();

    // The next sign-in starts a Mailroom with nothing in it, as the first-run screen shows.
    await cam.call('restart').catch(() => {});
    expect(await cam.call('accounts')).toEqual([]);
    expect(await cam.call('folders')).toEqual([]);
    expect(await cam.call('outbox')).toEqual([]);
    // Should the member never come back, it erases itself as any unopened Mailroom does.
    expect(await cam.call('alarmAt')).toBe((await cam.call<number>('lastOpened')) + 90 * DAY);
    device.close();
  }, 60_000);

  test('a Mailroom that holds no account erases itself all the same, whether none was added or the last was removed', async () => {
    // A member who signs in and adds nothing: no sync or send will ever set the alarm.
    const hal = member('hal', () => worker);
    expect(await hal.call('accounts')).toEqual([]);
    const opened = await hal.call<number>('lastOpened');
    expect(await hal.call('alarmAt')).toBe(opened + 90 * DAY);

    // One who adds an account and removes it: the next wake sleeps until the erase.
    const added = await hal.call<Account>('addAccount', setup);
    await hal.ready();
    await hal.call('removeAccount', added.id);
    const left = await hal.call<{ alarm: number; openedAt: number }>('wakeNow');
    expect(left.alarm).toBe(left.openedAt + 90 * DAY);

    // One whose last account went under a release that left no alarm: it sets one as it starts.
    await hal.call('forgetAlarm');
    await hal.call('restart').catch(() => {});
    expect(await hal.call('alarmAt')).toBe((await hal.call<number>('lastOpened')) + 90 * DAY);

    await hal.call('unopenedFor', 90);
    expect((await hal.call<{ alarm: number | null }>('wakeNow')).alarm).toBeNull();
    expect(await leftOf(hal)).toEqual({ tables: [], bodies: [] });
  }, 60_000);
});

describe('The Mailroom with the demo mailbox', () => {
  let worker: LocalWorker;
  // Cy's Mailroom fills once, and the tests after the first read it.
  const cy = member('cy', () => worker);
  beforeAll(async () => {
    worker = await mailrooms({ DEMO_MAILBOX: '10000', DEMO_MAILBOX_AT: AT });
  }, 120_000);
  afterAll(() => worker?.stop());

  test('erasing the demo mailbox leaves nothing of it in storage', async () => {
    const dee = member('dee', () => worker);
    const device = dee.device();
    await device.opened;
    await dee.until(async () => (await dee.page({ in: 'inbox' })).length > 0);
    // An opened message's body is cached, so there is something in the bucket to erase too.
    const [row] = await dee.page({ in: 'inbox' });
    await dee.call('body', (await dee.call<Message[]>('conversation', row!.id))[0]);

    await dee.call('eraseEverything');
    expect(await leftOf(dee)).toEqual({ tables: [], bodies: [] });
    device.close();
  }, 60_000);

  test('what devices keep has one name until an erase, which every open device hears', async () => {
    const eve = member('eve', () => worker);
    const device = eve.device();
    await device.opened;
    const { cache, notified } = await eve.call<ThisDevice>('thisDevice');
    expect(notified).toBe(false);
    expect((await eve.call<ThisDevice>('thisDevice')).cache).toBe(cache);
    // An opened body is in the bucket, which the hint must not come before.
    await eve.until(async () => (await eve.page({ in: 'inbox' })).length > 0);
    const [row] = await eve.page({ in: 'inbox' });
    await eve.call('body', (await eve.call<Message[]>('conversation', row!.id))[0]);

    await eve.call('slowBucket', 500);
    const erased = device.next((hint) => hint.changed === 'everything');
    const erasing = eve.call('eraseEverything');
    await erased;
    // A device refetching on the hint finds nothing of what was erased.
    expect((await eve.call<Stored>('stored')).bodies).toEqual([]);
    await erasing;
    expect((await eve.call<ThisDevice>('thisDevice')).cache).not.toBe(cache);
  }, 60_000);

  test('a sender’s mail goes on light paper for every device, once, and darkens again when turned off', async () => {
    const fay = member('fay', () => worker);
    const device = fay.device();
    await device.opened;
    const [account] = await fay.call<Account[]>('accounts');
    const lightFrom = async () =>
      (await fay.call<Account[]>('accounts')).find(({ id }) => id === account!.id)?.lightPaperFrom;
    expect(await lightFrom()).toEqual([]);

    // Every open device hears of it, so each shows that sender's mail on light paper.
    const heard = device.next((hint) => hint.changed === 'accounts');
    await fay.call('setLightPaper', account!.id, 'News@Example.com', true);
    await heard;
    expect(await lightFrom()).toEqual(['news@example.com']);
    await fay.call('setLightPaper', account!.id, 'news@example.com', true);
    await fay.call('setLightPaper', account!.id, 'kwame@example.net', true);
    expect(await lightFrom()).toEqual(['news@example.com', 'kwame@example.net']);

    await fay.call('setLightPaper', account!.id, 'news@example.com', false);
    expect(await lightFrom()).toEqual(['kwame@example.net']);
    await expect(
      fay.call('setLightPaper', account!.id, 'kwame@example.net', 'off'),
    ).rejects.toThrow('That isn’t on or off.');
    await expect(fay.call('setLightPaper', 'nowhere', 'kwame@example.net', false)).rejects.toThrow(
      'There is no such account.',
    );
    expect(await lightFrom()).toEqual(['kwame@example.net']);
  }, 60_000);

  test('a Mailroom left unopened for 30 days stops checking mail, and opening it picks up again', async () => {
    const gil = member('gil', () => worker);
    await gil.ready();
    // Closed but lately opened, it checks every few minutes.
    const checking = await gil.call<{ alarm: number }>('wakeNow');
    expect(checking.alarm - Date.now()).toBeGreaterThan(60_000);
    expect(checking.alarm - Date.now()).toBeLessThanOrEqual(5 * 60_000);

    await gil.call('unopenedFor', 30);
    // Its wakes come from the alarm alone from here, which opens nothing.
    const before = (await gil.call<Synced[]>('syncLog')).length;
    const rested = await gil.call<{ steps: number; alarm: number; openedAt: number }>('wakeNow');
    expect(rested.steps).toBe(0);
    expect((await gil.call<Synced[]>('syncLog')).length).toBe(before);
    // It sleeps until it would erase itself, with nothing to send sooner.
    expect(rested.alarm).toBe(rested.openedAt + 90 * DAY);

    // A device asks for something, and it checks mail at once, from the cursors it kept.
    await gil.call('folders');
    await gil.until(async () => (await gil.call<Synced[]>('syncLog')).length > before);
    const after = (await gil.call<Synced[]>('syncLog')).slice(before);
    expect(after.reduce((sum, { messages }) => sum + messages, 0)).toBe(0);
    expect(Date.now() - (await gil.call<number>('lastOpened'))).toBeLessThan(60_000);
  }, 60_000);

  test('a Mailroom left unopened for 90 days erases itself', async () => {
    const fay = member('fay', () => worker);
    await fay.until(async () => (await fay.page({ in: 'inbox' })).length > 0);
    const [row] = await fay.page({ in: 'inbox' });
    await fay.call('body', (await fay.call<Message[]>('conversation', row!.id))[0]);

    await fay.call('unopenedFor', 90);
    const erased = await fay.call<{ alarm: number | null }>('wakeNow');
    expect(erased.alarm).toBeNull();
    expect(await leftOf(fay)).toEqual({ tables: [], bodies: [] });
  }, 60_000);

  test('starts with Personal and Work, and fills each Inbox first and newest first', async () => {
    const device = cy.device();
    const inbox = (hint: Hint) => hint.changed === 'conversations' && hint.folder.path === 'INBOX';
    const first = device.next(inbox);
    const started = Date.now();
    await device.opened;
    await first;
    const { folder } = device.hints.find(inbox) as Extract<Hint, { changed: 'conversations' }>;
    const early = await cy.call<Page>('conversations', { in: 'folder', folder });
    const accounts = await cy.call<Account[]>('accounts');
    expect(accounts.map(({ name, stamp }) => [name, stamp])).toEqual([
      ['Personal', 'vermilion'],
      ['Work', 'teal'],
    ]);
    expect(accounts.find(({ id }) => id === folder.account)?.status).toBe('syncing');

    await cy.ready(120_000);
    console.log(`The demo mailbox synced in ${Date.now() - started} ms.`);
    // The Inbox's newest conversations were there from its first batch. Their rows change as
    // Sent and Archive fill in, but not which ones they are or their order in the Inbox.
    const final = await cy.call<Page>('conversations', { in: 'folder', folder });
    expect(early.items.map(({ id }) => id)).toEqual(final.items.map(({ id }) => id));
    // The newest mail is dated just before the fixed creation time, whenever this runs.
    const newest = Date.parse(final.items[0]!.date);
    expect(newest).toBeLessThan(Date.parse(AT));
    expect(newest).toBeGreaterThan(Date.parse(AT) - 86_400_000);

    // It filled over several wakes, none landing more than its share, and each account read ready
    // only once all of its mail was in.
    const wakes = await cy.call<Wake[]>('wakeLog');
    console.log(
      `It took ${wakes.length} wakes: ${wakes.map(({ steps }) => steps).join(', ')} steps.`,
    );
    expect(wakes.length).toBeGreaterThan(2);
    for (const { steps } of wakes) expect(steps).toBeLessThanOrEqual(WAKE.steps);
    const last = wakes.at(-1)!.accounts;
    expect(wakes[0]!.accounts.map(({ status }) => status)).toEqual(['syncing', 'syncing']);
    for (const { accounts } of wakes) {
      for (const [i, { status, messages }] of accounts.entries()) {
        if (status === 'ready') expect(messages).toBe(last[i]!.messages);
      }
    }
    expect(last.map(({ status }) => status)).toEqual(['ready', 'ready']);

    // Search reads every account at once: Sam is on mail in both.
    const found = await cy.call<Page>('conversations', { in: 'search', text: 'sam rivera' });
    expect(new Set(found.items.map(({ account }) => account))).toEqual(
      new Set(accounts.map(({ id }) => id)),
    );
    device.close();
  }, 180_000);

  test('saves a draft with its files in a demo account, where the composer finds it', async () => {
    const [, work] = await cy.call<Account[]>('accounts');
    const saved = await cy.save({
      ...draftIn(work!.id, 'Quarterly numbers'),
      attachments: [{ file: new File(['1,2,3'], 'numbers.csv', { type: 'text/csv' }) }],
    });
    await cy.until(async () =>
      (await cy.page({ in: 'drafts' })).some((row) => row.subject === 'Quarterly numbers'),
    );
    const body = await cy.call<Body>('body', saved);
    expect(body.attachments).toMatchObject([{ name: 'numbers.csv', type: 'text/csv', size: 5 }]);
    expect(body.headers.find(([name]) => name === 'From')?.[1]).toBe(
      'Sam Rivera <sam@work.trailmix.test>',
    );
  }, 30_000);

  test('a repository’s GitHub bundle row marks read and archives the mail it showed, which its moves undo', async () => {
    await cy.ready(120_000);
    // Personal's repository, where Work holds another's.
    const inInbox = async () => {
      for (let at = 0; ;) {
        const page = await cy.call<Page>('conversations', { in: 'inbox' }, at);
        const found = page.items.find(
          (item) => isBundle(item) && item.repository === 'trailmix-demo/toy-box',
        );
        if (found && isBundle(found)) return found;
        at += page.items.length;
        if (page.items.length === 0 || at >= page.total) return undefined;
      }
    };
    const row = (await inInbox())!;
    const scope = { bundle: row.id, through: row.date };
    expect((await cy.call<MessageRef[]>('setFlags', scope, { seen: true })).length).toBe(
      row.unread,
    );
    await cy.until(async () => (await inInbox())?.unread === 0);
    const moved = await cy.call<Moved[]>('move', scope, 'archive');
    expect(new Set(moved.map(({ from }) => from.path))).toEqual(new Set(['INBOX']));
    await cy.until(async () => (await inInbox()) === undefined);
    await cy.call(
      'move',
      moved.map(({ to }) => to),
      { account: row.account, path: 'INBOX' },
    );
    await cy.until(async () => (await inInbox())?.threads === row.threads);
  }, 180_000);

  test('never loads the IMAP provider’s code, however a member uses it', async () => {
    const device = cy.device();
    await device.opened;
    await cy.ready();
    const [row] = await cy.page({ in: 'inbox' });
    await cy.call('body', (await cy.call<Message[]>('conversation', row!.id))[0]);
    const [personal] = await cy.call<Account[]>('accounts');
    await cy.save(draftIn(personal!.id, 'Lunch'));
    await expect(cy.call('addAccount', setup)).rejects.toThrow('only the demo mailbox');
    expect(await cy.call<number>('imapLoadCount')).toBe(0);
    device.close();
  }, 60_000);
});

// A pull request's preview runs the Mailroom with the variables `wrangler.jsonc` gives previews,
// and production with its own.
describe('A pull request’s preview', () => {
  let worker: LocalWorker;
  let config: { vars?: Record<string, string>; previews: { vars: Record<string, string> } };
  beforeAll(async () => {
    config = Bun.JSONC.parse(
      await Bun.file(join(import.meta.dir, '../../../../wrangler.jsonc')).text(),
    ) as typeof config;
    // Previews take nothing from production, so no preview holds the key passwords are sealed with.
    worker = await mailrooms({ ...config.previews.vars, CREDENTIALS_KEY: undefined });
  }, 120_000);
  afterAll(() => worker?.stop());

  test('opens the demo mailbox without a key, and takes no other account, so it can never reach real mail', async () => {
    const dee = member('dee', () => worker);
    await expect(dee.call('addAccount', setup)).rejects.toThrow('only the demo mailbox');
    await dee.ready();
    expect((await dee.call<Account[]>('accounts')).map(({ provider }) => provider)).toEqual([
      'demo',
      'demo',
    ]);
    expect((await dee.page({ in: 'inbox' })).length).toBeGreaterThan(0);
    // Production's own variables never give it the demo mailbox, so it takes real accounts.
    expect(config.vars?.DEMO_MAILBOX).toBeUndefined();
  }, 120_000);
});

describe('A new demo Mailroom', () => {
  let worker: LocalWorker;
  beforeAll(async () => {
    // More than the first look reads of Personal's Inbox, and few enough that no reply in Sent lifts
    // an older conversation onto the first page once it lands, as some do at a preview's 2,000.
    worker = await mailrooms({ DEMO_MAILBOX: '200', DEMO_MAILBOX_AT: AT });
  }, 120_000);
  afterAll(() => worker?.stop());

  test('its first look shows its Inbox, with no wait for the alarm to fill it', async () => {
    const flo = member('flo', () => worker);
    const first = await flo.call<Page>('conversations', { in: 'inbox' }, 0);
    // More rows than a tall screen shows.
    expect(first.items.length).toBeGreaterThan(PAGE_SIZE / 2);
    await flo.ready();
    // The page holds what it will once the Mailroom is full, the Work account's newest mail too,
    // and the older mail that lands later fills it out.
    const full = await flo.call<Page>('conversations', { in: 'inbox' }, 0);
    const listed = new Set(full.items.map(({ id }) => id));
    expect(first.items.filter(({ id }) => !listed.has(id))).toEqual([]);
    expect(new Set(first.items.map(({ account }) => account)).size).toBe(2);
  }, 30_000);
});

describe('The Outbox', () => {
  describe('on a host Trail Mix files for', () => {
    let worker: LocalWorker;
    let account: Account;
    // No device of this member's ever opens, so only the alarm sends.
    const cal = member('cal', () => worker);

    beforeAll(async () => {
      await start('full');
      await Promise.all([empty(alice.email), empty(bob.email)]);
      worker = await mailrooms();
      account = await cal.call<Account>('addAccount', setup);
      await cal.ready();
    }, 120_000);

    afterAll(async () => {
      worker?.stop();
      await stop();
    });

    const { draftOf, drafted, outbox, whereIs } = sendingAs(cal, () => account);

    test('an undo inside the window delivers nothing and leaves the draft as it was', async () => {
      const saved = await drafted('Undone');
      const before = (await draftOnServer(saved)).source;
      const pressed = Date.now();
      const sending = await cal.send(saved);
      expect(sending).toMatchObject({
        draft: saved,
        to: [{ name: 'Bob', email: bob.email }],
        subject: 'Undone',
        state: 'waiting',
        attempts: 0,
      });
      expect(Date.parse(sending.sendAt) - pressed).toBeGreaterThanOrEqual(UNDO_SECONDS * 1000 - 50);
      // A row opens the conversation its draft is in, once the index holds the draft.
      await cal.until(async () => (await outbox())[0]?.conversation !== undefined);
      const [row] = await outbox();
      expect(row).toEqual({ ...sending, conversation: row!.conversation });
      const thread = await cal.call<Message[]>('conversation', row!.conversation);
      expect(thread.map(({ subject }) => subject)).toEqual(['Undone']);
      await expect(cal.call('conversations', { in: 'outbox' })).rejects.toThrow(
        'The Outbox is listed by outbox().',
      );

      expect(await cal.call<MessageRef>('cancelSend', sending.id)).toEqual(saved);
      expect(await outbox()).toEqual([]);
      await Bun.sleep(UNDO_SECONDS * 1000 + 2000);
      expect(await whereIs('Undone')).toEqual({ delivered: 0, sent: 0, drafts: 1 });
      expect((await draftOnServer(saved)).source).toEqual(before);
    }, 60_000);

    test('a draft on its way can’t be replaced until its send is undone', async () => {
      const saved = await drafted('Steady');
      const { id } = await cal.send(saved);
      await expect(cal.save(draftOf('Steady'), saved)).rejects.toThrow(
        'That draft is on its way. Undo the send to change it.',
      );
      await cal.call('cancelSend', id);
      await cal.save(draftOf('Steady, changed'), saved);
      // The save owes the draft it replaced a discard, which the next wake makes.
      await cal.until(async () => (await whereIs('Steady')).drafts === 0);
      expect(await whereIs('Steady')).toMatchObject({ delivered: 0, drafts: 0 });
    }, 60_000);

    test('a send that carries its last save files it in place of the draft before, and goes once', async () => {
      const before = await drafted('Carried');
      const press = crypto.randomUUID();
      const last = { save: draftOf('Carried, as last written'), replaces: before };
      const sending = await cal.call<Outgoing>('send', last, undefined, WINDOW_AGO, press);
      expect(sending).toMatchObject({ id: press, subject: 'Carried, as last written' });
      expect(sending.draft).not.toEqual(before);
      // Asking again, as a retry does, answers with the same send and files nothing more.
      expect(await cal.call<Outgoing>('send', last, undefined, WINDOW_AGO, press)).toMatchObject({
        id: press,
        draft: sending.draft,
      });
      await cal.until(async () => (await outbox()).length === 0, 60_000);
      expect(await whereIs('Carried, as last written')).toEqual({
        delivered: 1,
        sent: 1,
        drafts: 0,
      });
      expect(await whereIs('Carried')).toEqual({ delivered: 0, sent: 0, drafts: 0 });
    }, 90_000);

    test('a forward goes with its original under the note, as its last save wrote it', async () => {
      await deliver(
        alice.email,
        message({
          id: 'lanterns',
          subject: 'Lanterns',
          text: 'Lanterns at dusk.',
          html: '<p>Lanterns at <b>dusk</b>.</p><img src="cid:logo@example.com" alt="">',
          logo: true,
        }),
      );
      // Found on the server, since this member's alarm hasn't checked mail since it came.
      const [row] = await cal.page({ in: 'search', text: 'Lanterns', fullText: true });
      const [lanterns] = await cal.call<Message[]>('conversation', row!.id);

      const save = { ...draftOf('Fwd: Lanterns'), forwards: refOf(lanterns!) };
      await cal.call('send', { save }, undefined, WINDOW_AGO, crypto.randomUUID());
      await cal.until(async () => (await outbox()).length === 0, 60_000);
      expect(await whereIs('Fwd: Lanterns')).toEqual({ delivered: 1, sent: 1, drafts: 0 });
      const source = await inFolder(bob, 'INBOX', async (client) => {
        for await (const { envelope, source } of client.fetch('1:*', {
          envelope: true,
          source: true,
        })) {
          if (envelope?.subject === 'Fwd: Lanterns') return source!;
        }
        throw new Error('Bob has no Fwd: Lanterns.');
      });
      const delivered = await PostalMime.parse(source);
      expect(delivered.text).toStartWith('About Fwd: Lanterns.\n');
      expect(delivered.text).toContain('Lanterns at dusk.');
      expect(delivered.html).toContain('Lanterns at <b>dusk</b>.');
      expect(delivered.inReplyTo).toBe('<lanterns@example.com>');
      expect(
        delivered.attachments.map(({ related, content }) => ({
          related,
          content: [...new Uint8Array(content as ArrayBuffer)],
        })),
      ).toEqual([{ related: true, content: [...LOGO] }]);
    }, 90_000);

    test('a press a restart cut short once its save was filed finds that draft when asked again, and goes once', async () => {
      const before = await drafted('Cut short');
      const press = crypto.randomUUID();
      const last = { save: draftOf('Cut short, as last written'), replaces: before };
      await cal.call('cutNextFiling', 'restart');
      await expect(cal.call('send', last, undefined, 0, press)).rejects.toThrow();
      const sending = await cal.call<Outgoing>('send', last, undefined, WINDOW_AGO, press);
      expect(sending).toMatchObject({ id: press, subject: 'Cut short, as last written' });
      await cal.until(async () => (await outbox()).length === 0, 60_000);
      expect(await whereIs('Cut short, as last written')).toEqual({
        delivered: 1,
        sent: 1,
        drafts: 0,
      });
      expect(await whereIs('Cut short')).toEqual({ delivered: 0, sent: 0, drafts: 0 });
    }, 90_000);

    test('a save whose answer was lost answers with the draft it filed, and files no other', async () => {
      await cal.call('cutNextFiling', 'answer');
      const saved = await drafted('Unanswered');
      expect(new TextDecoder().decode((await draftOnServer(saved)).source)).toContain(
        'About Unanswered.',
      );
      expect(await whereIs('Unanswered')).toEqual({ delivered: 0, sent: 0, drafts: 1 });

      // A send carrying its save, whose answer was lost, goes once.
      const press = crypto.randomUUID();
      await cal.call('cutNextFiling', 'answer');
      await cal.call('send', { save: draftOf('Unanswered, sent') }, undefined, WINDOW_AGO, press);
      await cal.until(async () => (await outbox()).length === 0, 60_000);
      expect(await whereIs('Unanswered, sent')).toEqual({ delivered: 1, sent: 1, drafts: 0 });
    }, 90_000);

    test('a save a restart cut short once it was filed, asked again under its id, answers with that draft and files no other', async () => {
      const id = crypto.randomUUID();
      const save = draftOf('Saved before the restart');
      await cal.call('cutNextFiling', 'restart');
      await expect(cal.call('saveDraft', save, undefined, id, false)).rejects.toThrow();
      const saved = await cal.call<MessageRef>('saveDraft', save, undefined, id, true);
      expect(new TextDecoder().decode((await draftOnServer(saved)).source)).toContain(
        'About Saved before the restart.',
      );
      expect(await whereIs('Saved before the restart')).toEqual({
        delivered: 0,
        sent: 0,
        drafts: 1,
      });
    }, 60_000);

    test('a save asked again while its first ask is still being filed answers as that one does, and files no other', async () => {
      const id = crypto.randomUUID();
      const save = draftOf('Asked meanwhile');
      await cal.call('holdDrafts');
      const first = cal.call<MessageRef>('saveDraft', save, undefined, id, false);
      let again: Promise<MessageRef>;
      try {
        await cal.until(async () => (await cal.call<number>('draftsHeld')) === 1);
        again = cal.call<MessageRef>('saveDraft', save, undefined, id, true);
        // Long enough for an ask that didn't wait for the first to reach the server too.
        await Bun.sleep(1_000);
      } finally {
        await cal.call('letDraftsFile');
      }
      expect(await again).toEqual(await first);
      expect(await whereIs('Asked meanwhile')).toEqual({ delivered: 0, sent: 0, drafts: 1 });
    }, 60_000);

    test('an undo while a send’s last save is filed keeps it as a draft, and nothing goes', async () => {
      const press = crypto.randomUUID();
      await cal.call('holdDrafts');
      const sending = cal.call<Outgoing>('send', { save: draftOf('Kept') }, undefined, 0, press);
      sending.catch(() => {});
      let undoing: Promise<MessageRef>;
      try {
        await cal.until(async () => (await cal.call<number>('draftsHeld')) === 1);
        undoing = cal.call<MessageRef>('cancelSend', press);
        await cal.until(() => cal.call<boolean>('isUndoing', press));
      } finally {
        await cal.call('letDraftsFile');
      }
      const kept = await undoing;
      await expect(sending).rejects.toThrow('The send was undone.');
      expect(await outbox()).toEqual([]);
      expect(kept.path).toBe('Drafts');
      expect(new TextDecoder().decode((await draftOnServer(kept)).source)).toContain('About Kept.');
      expect(await whereIs('Kept')).toEqual({ delivered: 0, sent: 0, drafts: 1 });
    }, 60_000);

    test('an undo after the window closed while the last save was filed is refused, and it goes', async () => {
      const press = crypto.randomUUID();
      await cal.call('holdDrafts');
      // The device waited out the whole window before it could ask.
      const sending = cal.call<Outgoing>(
        'send',
        { save: draftOf('Late') },
        undefined,
        WINDOW_AGO,
        press,
      );
      sending.catch(() => {});
      try {
        await cal.until(async () => (await cal.call<number>('draftsHeld')) === 1);
        await expect(cal.call('cancelSend', press)).rejects.toThrow(
          'It is being sent, so it can’t be undone.',
        );
      } finally {
        await cal.call('letDraftsFile');
      }
      expect(await sending).toMatchObject({ id: press });
      await cal.until(async () => (await outbox()).length === 0, 60_000);
      expect(await whereIs('Late')).toEqual({ delivered: 1, sent: 1, drafts: 0 });
    }, 90_000);

    test('a press asked again answers as its first ask did, once it went and once it was undone', async () => {
      const saved = await drafted('Asked twice');
      const press = crypto.randomUUID();
      const sending = await cal.call<Outgoing>('send', saved, undefined, 0, press);
      expect(await cal.call<Outgoing>('send', saved, undefined, 0, press)).toEqual(sending);
      await cal.until(async () => (await outbox()).length === 0, 60_000);
      // The device never heard, and asks again once the draft has gone from Drafts.
      expect(await cal.call<Outgoing>('send', saved, undefined, 30_000, press)).toMatchObject({
        id: press,
        draft: saved,
      });
      expect(await outbox()).toEqual([]);
      expect(await whereIs('Asked twice')).toEqual({ delivered: 1, sent: 1, drafts: 0 });

      // An Undo asked again gives back the same draft, and the press stays undone.
      const kept = await drafted('Undone twice');
      const undone = crypto.randomUUID();
      await cal.call('send', kept, undefined, 0, undone);
      expect(await cal.call<MessageRef>('cancelSend', undone)).toEqual(kept);
      expect(await cal.call<MessageRef>('cancelSend', undone)).toEqual(kept);
      await expect(cal.call('send', kept, undefined, 0, undone)).rejects.toThrow(
        'The send was undone.',
      );
      expect(await outbox()).toEqual([]);
    }, 90_000);

    test('an Undo that reaches the Mailroom before its press keeps it from ever going', async () => {
      const saved = await drafted('Overtaken');
      // The press carries its last save, which goes nowhere either.
      const carried = crypto.randomUUID();
      expect(await cal.call('cancelSend', carried)).toBeNull();
      await expect(
        cal.call(
          'send',
          { save: draftOf('Overtaken, saved'), replaces: saved },
          undefined,
          0,
          carried,
        ),
      ).rejects.toThrow('The send was undone.');
      expect(await outbox()).toEqual([]);
      expect(await whereIs('Overtaken')).toEqual({ delivered: 0, sent: 0, drafts: 1 });
      expect(await whereIs('Overtaken, saved')).toEqual({ delivered: 0, sent: 0, drafts: 0 });
    }, 60_000);

    test('a send scheduled ahead goes at its time, with no device open', async () => {
      const saved = await drafted('Scheduled');
      const at = new Date(Date.now() + 5_000).toISOString();
      const sending = await cal.send(saved, at, WINDOW_AGO);
      expect(sending.sendAt).toBe(at);
      // Saving another draft wakes the Mailroom to sync it, and that wake keeps the send's time.
      await drafted('Meanwhile');
      await cal.until(async () => (await outbox()).length === 0, 60_000);
      expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(at));
      expect(await whereIs('Scheduled')).toEqual({ delivered: 1, sent: 1, drafts: 0 });
    }, 90_000);

    test('a send the server refuses stays failed with its reason, and goes on Retry', async () => {
      pauseSending(alice.email, true);
      const saved = await drafted('Refused');
      const { id } = await cal.send(saved, undefined, WINDOW_AGO);
      await cal.until(async () => (await outbox())[0]?.state === 'failed', 60_000);
      const [failed] = await outbox();
      expect(failed).toMatchObject({ id, state: 'failed', attempts: 1 });
      expect(failed!.error).toMatch(/^localhost refused it: 554 5\.7\.1 Sending is paused/);
      expect(await whereIs('Refused')).toEqual({ delivered: 0, sent: 0, drafts: 1 });

      pauseSending(alice.email, false);
      expect(await cal.call<Outgoing>('retrySend', id)).toMatchObject({ state: 'waiting' });
      await cal.until(async () => (await outbox()).length === 0, 60_000);
      expect(await whereIs('Refused')).toEqual({ delivered: 1, sent: 1, drafts: 0 });
    }, 90_000);

    test('changing a draft whose send failed takes that send out of the Outbox', async () => {
      pauseSending(alice.email, true);
      const saved = await drafted('Fixed');
      try {
        await cal.send(saved, undefined, WINDOW_AGO);
        await cal.until(async () => (await outbox())[0]?.state === 'failed', 60_000);
      } finally {
        pauseSending(alice.email, false);
      }
      const fixed = await cal.save(draftOf('Fixed, again'), saved);
      expect(await outbox()).toEqual([]);
      const sending = await cal.send(fixed);
      try {
        // The sync the save owed may fold the draft in between, naming its conversation as well.
        expect(await outbox()).toMatchObject([{ id: sending.id, draft: fixed, state: 'waiting' }]);
      } finally {
        await cal.call('cancelSend', sending.id);
      }
    }, 90_000);

    test('a restart before the Outbox records acceptance holds the send, saying it may have gone', async () => {
      const saved = await drafted('Interrupted');
      await cal.call('restartWhenAccepted');
      const { id } = await cal.send(saved, undefined, WINDOW_AGO);
      await cal.until(async () => (await outbox())[0]?.state === 'failed', 60_000);
      expect((await outbox())[0]).toMatchObject({ id, state: 'failed', error: RESTARTED });
      // The host had the message, and the draft waits as it was.
      expect(await whereIs('Interrupted')).toEqual({ delivered: 1, sent: 0, drafts: 1 });
    }, 90_000);
  });
});

describe('The Outbox, on Zoho, which files its own copy in Sent when it likes', () => {
  let worker: LocalWorker;
  let account: Account;
  const dee = member('dee', () => worker);
  const { drafted, outbox, copiesOf, whereIs } = sendingAs(dee, () => account);

  beforeAll(async () => {
    await start('zoho');
    await Promise.all([empty(alice.email), empty(bob.email)]);
    // `localhost` stands in for Zoho's hosts, which file their own copy. Dee adds her account as
    // Other, so it's the host that has the Outbox wait for Zoho's copy, not the form.
    worker = await mailrooms({
      HOSTS_STAND_IN: JSON.stringify({ localhost: { filesSent: true } }),
    });
    account = await dee.call<Account>('addAccount', setup);
    await dee.ready();
  }, 120_000);

  afterAll(async () => {
    worker?.stop();
    await stop();
  });

  /** Sends a draft, and comes back once the host has accepted it and the Outbox waits on filing. */
  async function accepted(subject: string) {
    await dee.send(await drafted(subject), undefined, WINDOW_AGO);
    await dee.until(async () => (await outbox())[0]?.state === 'accepted', 60_000);
  }
  const gone = () => dee.until(async () => (await outbox()).length === 0, 60_000);

  test('a copy Zoho files before it replies is the only one in Sent', async () => {
    fileSentCopies(alice.email, 'at-once');
    await dee.send(await drafted('At once'), undefined, WINDOW_AGO);
    await gone();
    expect(await whereIs('At once')).toEqual({ delivered: 1, sent: 1, drafts: 0 });
  }, 60_000);

  test('the Outbox waits for a copy Zoho files late, and adds none of its own', async () => {
    fileSentCopies(alice.email, 'held');
    await accepted('Late');
    // It has looked in Sent at 0, 2 and 4 seconds, and left the draft and Sent as they were.
    await Bun.sleep(5000);
    expect(await outbox()).toMatchObject([{ state: 'accepted' }]);
    expect(await copiesOf('Late')).toEqual({ delivered: 1, sent: 0, drafts: 1 });
    await settled();
    await gone();
    expect(await whereIs('Late')).toEqual({ delivered: 1, sent: 1, drafts: 0 });
  }, 90_000);

  test('once its wait is over, the Outbox files the copy Zoho never did', async () => {
    fileSentCopies(alice.email, 'never');
    await accepted('Never');
    expect(await copiesOf('Never')).toEqual({ delivered: 1, sent: 0, drafts: 1 });
    await dee.call('hostFilingOverdue');
    await gone();
    expect(await whereIs('Never')).toEqual({ delivered: 1, sent: 1, drafts: 0 });
  }, 90_000);

  test('a restart while the Outbox waits for Zoho’s copy still leaves exactly one', async () => {
    fileSentCopies(alice.email, 'held');
    await accepted('Restarted');
    await dee.call('restart').catch(() => {});
    // The Mailroom that starts next goes on waiting, from when the host accepted the message.
    await Bun.sleep(3000);
    const [waiting] = await outbox();
    expect(waiting).toMatchObject({ state: 'accepted' });
    expect(Date.now() - Date.parse(waiting!.acceptedAt!)).toBeGreaterThanOrEqual(3000);
    expect(await copiesOf('Restarted')).toEqual({ delivered: 1, sent: 0, drafts: 1 });
    await settled();
    await gone();
    expect(await whereIs('Restarted')).toEqual({ delivered: 1, sent: 1, drafts: 0 });
  }, 90_000);

  test('after a restart cut a send short, Retry finds the copy Zoho filed and delivers nothing again', async () => {
    fileSentCopies(alice.email, 'later');
    await dee.call('restartWhenAccepted');
    const { id } = await dee.send(await drafted('Interrupted'), undefined, WINDOW_AGO);
    await dee.until(async () => (await outbox())[0]?.state === 'failed', 60_000);
    expect((await outbox())[0]).toMatchObject({ id, state: 'failed', error: RESTARTED });
    expect(await whereIs('Interrupted')).toEqual({ delivered: 1, sent: 1, drafts: 1 });
    await dee.call('retrySend', id);
    await gone();
    expect(await whereIs('Interrupted')).toEqual({ delivered: 1, sent: 1, drafts: 0 });
  }, 90_000);

  test('an account set up as Zoho on hosts no preset names files its own copy at once', async () => {
    const gil = member('gil', () => worker);
    const there = await gil.call<Account>('addAccount', {
      ...setupOf(alice, 'Elsewhere', '127.0.0.1'),
      preset: 'zoho',
    });
    await gil.ready();
    const elsewhere = sendingAs(gil, () => there);
    fileSentCopies(alice.email, 'never');
    await gil.send(await elsewhere.drafted('Elsewhere'), undefined, WINDOW_AGO);
    // Waiting for a copy from the host, as for Zoho, would hold it well past this.
    await gil.until(async () => (await elsewhere.outbox()).length === 0, 20_000);
    expect(await whereIs('Elsewhere')).toEqual({ delivered: 1, sent: 1, drafts: 0 });
  }, 60_000);
});

/** Sending as a member with Alice's account: drafts to Bob, the Outbox, and where a subject is. */
function sendingAs(person: ReturnType<typeof member>, account: () => Account) {
  /** A draft from Alice to Bob. */
  const draftOf = (subject: string) => draftIn(account().id, subject);
  /** How many times a subject is in Bob's Inbox, Alice's Sent and Alice's Drafts, as of now. */
  async function copiesOf(subject: string) {
    const count = async (user: User, path: string) =>
      (await onServer(path, 'subject', user)).filter((held) => held === subject).length;
    return {
      delivered: await count(bob, 'INBOX'),
      sent: await count(alice, 'Sent'),
      drafts: await count(alice, 'Drafts'),
    };
  }
  return {
    draftOf,
    drafted: (subject: string) => person.save(draftOf(subject)),
    outbox: () => person.call<Outgoing[]>('outbox'),
    copiesOf,
    /** The same, once the host has filed every copy of its own it owes. */
    whereIs: async (subject: string) => {
      await settled();
      return copiesOf(subject);
    },
  };
}

/** A draft to Bob in an account, as the composer saves it. */
function draftIn(account: string, subject: string) {
  return {
    account,
    to: [{ name: 'Bob', email: bob.email }],
    cc: [],
    bcc: [],
    subject,
    markdown: `About ${subject}.\n`,
    attachments: [],
  };
}

/** What a Mailroom stores: each table's rows, and the keys of the bodies its bucket holds. */
type Stored = { tables: Record<string, Record<string, unknown>[]>; bodies: string[] };

/**
 * The tables that still hold rows, besides those `kept`, the schema's version and the search
 * tables' own bookkeeping, and the bodies left in the bucket.
 */
async function leftOf(who: ReturnType<typeof member>, ...kept: string[]) {
  const { tables, bodies } = await who.call<Stored>('stored');
  const left = Object.entries(tables).filter(
    ([name, rows]) =>
      rows.length && name !== 'schema' && !kept.includes(name) && !/^(people_)?search_/.test(name),
  );
  return { tables: left.map(([name]) => name), bodies };
}

/**
 * The Message-ID of each message in a folder of Alice's on the server, or another of its envelope's
 * fields, or another user's.
 */
function onServer(path: string, field: 'messageId' | 'subject' = 'messageId', user: User = alice) {
  return inFolder(user, path, async (client) => {
    const found: string[] = [];
    if (!client.mailbox || client.mailbox.exists === 0) return found;
    for await (const { envelope } of client.fetch('1:*', { envelope: true })) {
      found.push(envelope?.[field] ?? '');
    }
    return found;
  });
}

/** A message of Alice's on the server, as its raw source and its flags. */
function draftOnServer(ref: MessageRef): Promise<{ source: Uint8Array; flags: string[] }> {
  return inFolder(alice, ref.path, async (client) => {
    const found = await client.fetchOne(
      String(ref.uid),
      { source: true, flags: true },
      { uid: true },
    );
    if (!found || !found.source) throw new Error(`UID ${ref.uid} isn’t in ${ref.path}.`);
    return { source: new Uint8Array(found.source), flags: [...(found.flags ?? [])] };
  });
}

/** Alice's folders, as the server lists them. */
const foldersOnServer = () =>
  overImap(alice, async (client) => (await client.list()).map((folder) => folder.path));

/** Alice's mailbox: two letters, and a question in Sent with its reply in Inbox. */
function seed() {
  return overImap(alice, async (client) => {
    await client.append('INBOX', message({ id: 'garden', subject: 'Garden', minutesAgo: 90 }));
    await client.append('INBOX', message({ id: 'tickets', subject: 'Tickets', minutesAgo: 60 }));
    await client.append(
      'Sent',
      message({ id: 'lunch', subject: 'Lunch', minutesAgo: 30, from: alice.email, to: bob.email }),
      ['\\Seen'],
    );
    await client.append(
      'INBOX',
      message({ id: 'lunch-reply', subject: 'Re: Lunch', minutesAgo: 10, inReplyTo: 'lunch' }),
    );
    // Older than the index keeps, so only the server's own search finds it.
    const date = new Date(Date.now() - 2 * 365 * DAY);
    await client.append(
      'Archive',
      message({ id: 'old', subject: 'Old letter', date, text: 'A periwinkle teapot.' }),
      ['\\Seen'],
      date,
    );
  });
}
