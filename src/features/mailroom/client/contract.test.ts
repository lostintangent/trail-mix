import { expect, test } from 'bun:test';
import { COMMANDS, MAX_FILE_BYTES, QUERIES, readCall, receivedCall, sendable } from './contract.ts';

/** A call as a client asks it of `/api/<name>`. */
const asked = (name: string, body: string | FormData) =>
  new Request(`https://mail.example.com/api/${name}`, { method: 'POST', body });

test('a query or command on the contract reaches the Mailroom with its arguments', () => {
  const view = { in: 'inbox' };

  expect(readCall(QUERIES, { name: 'conversations', args: [view] })).toEqual({
    name: 'conversations',
    args: [view],
  });
  expect(readCall(COMMANDS, { name: 'eraseEverything', args: [] })).toEqual({
    name: 'eraseEverything',
    args: [],
  });
});

test('nothing else a Durable Object answers can be called from a browser', () => {
  const outside = ['fetch', 'alarm', 'webSocketMessage', 'source', 'part', 'constructor'];
  const inherited = ['toString', '__proto__', 'hasOwnProperty'];

  for (const name of [...outside, ...inherited]) {
    expect(() => readCall(QUERIES, { name, args: [] })).toThrow(TypeError);
    expect(() => readCall(COMMANDS, { name, args: [] })).toThrow(TypeError);
  }
});

// The demo counts no query as a change, so a command can't pass for one.
test('a command can’t travel as a query', () => {
  for (const name of COMMANDS) {
    expect(() => readCall(QUERIES, { name, args: [] })).toThrow(TypeError);
  }
});

test('a call that isn’t a name and a list of arguments is refused', () => {
  for (const input of [
    null,
    'accounts',
    { name: 'accounts' },
    { name: 'accounts', args: 'all' },
    { name: ['accounts'], args: [] },
  ]) {
    expect(() => readCall(QUERIES, input)).toThrow(TypeError);
  }
});

test('a call carrying files travels as form data and reaches the Mailroom with their bytes', async () => {
  const image = new File([new Uint8Array([137, 80, 78, 71])], 'chart.png', { type: 'image/png' });
  const plan = new File(['%PDF'], 'plan.pdf', { type: 'application/pdf' });
  const draft = {
    subject: 'Lunch',
    attachments: [{ file: image, contentId: 'chart@trailmix.invalid' }, { file: plan }],
  };
  const sent = sendable([draft, { uid: 7 }]);
  expect(sent).toBeInstanceOf(FormData);

  expect(await receivedCall(COMMANDS, 'saveDraft', asked('saveDraft', sent))).toEqual({
    name: 'saveDraft',
    args: [
      {
        subject: 'Lunch',
        attachments: [
          {
            file: {
              name: 'chart.png',
              type: 'image/png',
              content: new Uint8Array([137, 80, 78, 71]),
            },
            contentId: 'chart@trailmix.invalid',
          },
          {
            file: {
              name: 'plan.pdf',
              type: 'application/pdf',
              content: new TextEncoder().encode('%PDF'),
            },
          },
        ],
      },
      { uid: 7 },
    ],
  });
});

test('an optional argument left out of a call arrives left out, not as null', async () => {
  const notes = new File(['Bring a jacket.'], 'notes.txt', { type: 'text/plain' });
  const sent = sendable([{ attachments: [{ file: notes }] }, undefined]);
  expect((await receivedCall(COMMANDS, 'saveDraft', asked('saveDraft', sent))).args).toHaveLength(
    1,
  );
});

test('a call without files travels as a JSON array of its arguments', async () => {
  const args = [[{ uid: 1 }], { seen: true }];
  expect(sendable(args)).toBe(JSON.stringify(args));
  expect(await receivedCall(COMMANDS, 'setFlags', asked('setFlags', sendable(args)))).toEqual({
    name: 'setFlags',
    args,
  });
});

/** Form data as `sendable` would send `args` and `files`. */
const form = (args: unknown[], files: File[] = []) => {
  const data = new FormData();
  data.set('args', JSON.stringify(args));
  files.forEach((file, n) => data.set(`file${n}`, file));
  return data;
};

test('form data gets no further than JSON would', async () => {
  await expect(receivedCall(COMMANDS, 'source', asked('source', form([])))).rejects.toThrow(
    TypeError,
  );
});

test('a call can’t name a file it didn’t send', async () => {
  await expect(
    receivedCall(COMMANDS, 'saveDraft', asked('saveDraft', form([{ file: { $file: 1 } }]))),
  ).rejects.toThrow(TypeError);
});

test('the files on one call can’t outgrow what a Durable Object call holds', async () => {
  const big = new File([new Uint8Array(MAX_FILE_BYTES + 1)], 'big.bin');
  await expect(
    receivedCall(COMMANDS, 'saveDraft', asked('saveDraft', form([{ file: { $file: 0 } }], [big]))),
  ).rejects.toThrow(TypeError);
});
