import { describe, expect, test } from 'bun:test';
import { placeAt, type Message } from '../../mail/core/index.ts';
import { noticesOf } from './notices.ts';
import { noticeIn, PUSH_BYTES, pushOf, type PushMessage } from './push.ts';

const ACCOUNTS: Record<string, string> = { personal: 'Personal', work: 'Work' };
const nameOf = (id: string) => ACCOUNTS[id];

function message(uid: number, change: Partial<Message> = {}): Message {
  return {
    account: 'personal',
    path: 'INBOX',
    uidValidity: 7,
    uid,
    messageId: `<${uid}@example.com>`,
    references: [],
    from: { name: 'Ada Park', email: 'ada@example.com' },
    to: [{ email: 'sam@trailmix.test' }],
    cc: [],
    subject: 'Trip photos',
    date: `2026-11-10T12:00:0${uid % 10}Z`,
    preview: 'Here are the ones from the ridge.',
    flags: { seen: false, flagged: false, draft: false },
    hasAttachments: false,
    verified: false,
    conversation: `personal:mail:${uid}`,
    ...change,
  };
}

describe('a notice', () => {
  test('names the sender, says the subject and preview, and opens its conversation', () => {
    const [notice] = noticesOf([message(1)], nameOf);
    expect(notice).toEqual({
      title: 'Ada Park',
      body: 'Trip photos\nHere are the ones from the ridge.',
      tag: 'personal:mail:1',
      navigate: '/?open=personal:mail:1',
      message: { account: 'personal', path: 'INBOX', uidValidity: 7, uid: 1 },
    });
    expect(placeAt(notice!.navigate)).toEqual({ view: { in: 'inbox' }, open: 'personal:mail:1' });
  });

  test('names a sender with no name by their address, and leaves out what is empty', () => {
    const [notice] = noticesOf(
      [message(1, { from: { email: 'ada@example.com' }, preview: ' ' })],
      nameOf,
    );
    expect(notice).toMatchObject({ title: 'ada@example.com', body: 'Trip photos' });
  });

  test('is one per conversation, about its newest news, newest conversation first', () => {
    const notices = noticesOf(
      [
        message(1, { conversation: 'personal:mail:a', subject: 'Older' }),
        message(3, { conversation: 'personal:mail:b' }),
        message(2, { conversation: 'personal:mail:a', subject: 'Newer' }),
      ],
      nameOf,
    );
    expect(notices.map(({ tag, body }) => [tag, body.split('\n')[0]])).toEqual([
      ['personal:mail:b', 'Trip photos'],
      ['personal:mail:a', 'Newer'],
    ]);
  });

  test('clips a long subject to more than a notification shows', () => {
    const [notice] = noticesOf([message(1, { subject: 'x'.repeat(500) })], nameOf);
    expect(notice!.body.split('\n')[0]).toHaveLength(200);
    expect(notice!.body.split('\n')[0]!.endsWith('…')).toBe(true);
  });
});

test('past three conversations, news becomes one summary, naming the accounts, that opens the Inbox', () => {
  const news = [
    message(1),
    message(2, { account: 'work', conversation: 'work:mail:2' }),
    message(3),
    message(4, { account: 'work', conversation: 'work:mail:4' }),
  ];
  expect(noticesOf(news.slice(0, 3), nameOf)).toHaveLength(3);
  expect(noticesOf(news, nameOf)).toEqual([
    { title: '4 new messages', body: 'In Personal and Work', tag: 'news', navigate: '/' },
  ]);
});

describe('a push', () => {
  test('is a mutable Declarative Web Push message carrying the message to act on', () => {
    const [notice] = noticesOf([message(1)], nameOf);
    expect(pushOf(notice!)).toEqual({
      web_push: 8030,
      mutable: true,
      notification: {
        title: 'Ada Park',
        body: 'Trip photos\nHere are the ones from the ridge.',
        tag: 'personal:mail:1',
        navigate: '/?open=personal:mail:1',
        lang: 'en',
        data: { message: { account: 'personal', path: 'INBOX', uidValidity: 7, uid: 1 } },
      },
    });
  });

  test('is read back into its notice, with or without a message', () => {
    const notices = noticesOf([message(1)], nameOf);
    const summary = noticesOf(
      [1, 2, 3, 4].map((uid) => message(uid)),
      nameOf,
    );
    for (const notice of [...notices, ...summary]) {
      expect(noticeIn(JSON.parse(JSON.stringify(pushOf(notice))))).toEqual(notice);
    }
  });

  test('that is not a notice reads as none, and a malformed message ref is dropped', () => {
    expect(noticeIn('hello')).toBeUndefined();
    expect(noticeIn({ notification: { title: 'Hi', navigate: '/' } })).toBeUndefined();
    expect(noticeIn({ web_push: 8030, notification: { title: 'Hi' } })).toBeUndefined();
    const forged = {
      web_push: 8030,
      notification: {
        title: 'Hi',
        navigate: '/',
        data: { message: { account: 'a', path: 'INBOX', uid: 'x' } },
      },
    };
    expect(noticeIn(forged)).toEqual({ title: 'Hi', body: '', tag: '', navigate: '/' });
  });

  test('fits its size however long its words, giving up its preview’s end first, then its title’s', () => {
    const bytes = (push: PushMessage) => new TextEncoder().encode(JSON.stringify(push)).byteLength;
    const [notice] = noticesOf(
      [
        message(1, {
          from: { name: '😀'.repeat(400), email: 'a@b.c' },
          subject: '😀'.repeat(400),
          preview: '𝕏'.repeat(400),
        }),
      ],
      nameOf,
    );
    const push = pushOf(notice!);
    expect(bytes(push)).toBeLessThan(PUSH_BYTES);
    expect(bytes(push)).toBeGreaterThan(PUSH_BYTES - 8);
    expect(push.notification.title).toBe(notice!.title);
    expect(push.notification.body).toStartWith(`${notice!.body.split('\n')[0]}\n𝕏`);
    expect(push.notification.body).toEndWith('𝕏…');

    const conversation = 'c'.repeat(1_000);
    const long = { title: '😀'.repeat(200), body: 'Trip photos', tag: conversation };
    const clipped = pushOf({ ...long, navigate: `/?open=${conversation}` }).notification;
    expect(bytes({ ...push, notification: clipped })).toBeLessThan(PUSH_BYTES);
    expect([clipped.body, clipped.title.at(-1)]).toEqual(['', '…']);
  });
});
