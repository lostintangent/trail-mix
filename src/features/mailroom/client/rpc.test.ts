import { afterEach, expect, spyOn, test } from 'bun:test';
import { mailroom, type Unanswered } from './rpc.ts';

/** The Worker, answering every call with `answer` and keeping each request it was asked. */
function worker(answer: () => Response) {
  const asked: Request[] = [];
  const answering = (input: string, init?: RequestInit) => {
    asked.push(new Request(new URL(input, 'https://mail.example.com'), init));
    return Promise.resolve(answer());
  };
  spyOn(globalThis, 'fetch').mockImplementation(answering as typeof fetch);
  return asked;
}

afterEach(() => {
  (globalThis.fetch as unknown as { mockRestore?: () => void }).mockRestore?.();
});

/** What a call that failed threw. */
const failed = (call: Promise<unknown>) =>
  call.then(
    () => {
      throw new Error('The call was answered.');
    },
    (error: unknown) => error as Unanswered,
  );

test('a call is a POST to /api with its arguments as JSON, and the Worker’s ok answer is its own', async () => {
  const asked = worker(() => Response.json([{ id: 'first' }]));
  expect((await mailroom.conversation('first')) as unknown).toEqual([{ id: 'first' }]);
  expect(asked.map(({ method, url }) => [method, url])).toEqual([
    ['POST', 'https://mail.example.com/api/conversation'],
  ]);
  expect(asked[0]!.headers.get('Content-Type')).toBe('application/json');
  expect(await asked[0]!.json()).toEqual(['first']);
});

test('a call with nothing to answer resolves with nothing', async () => {
  worker(() => Response.json(null));
  expect(await mailroom.cancelSend('press-1')).toBeUndefined();
});

test('an argument left out goes as null, and none at all after the last one given', async () => {
  const asked = worker(() => Response.json({ items: [], total: 0 }));
  await mailroom.conversations({ in: 'flagged' }, undefined, 'conversation-1');
  await mailroom.conversations({ in: 'flagged' }, undefined, undefined);
  expect(await Promise.all(asked.map((request) => request.json()))).toEqual([
    [{ in: 'flagged' }, null, 'conversation-1'],
    [{ in: 'flagged' }],
  ]);
});

test('a command carrying files sends them as form data, named in its arguments', async () => {
  const asked = worker(() => Response.json(null));
  const file = new File(['%PDF'], 'plan.pdf', { type: 'application/pdf' });
  await mailroom.saveDraft({ attachments: [file] } as never, undefined, 'draft-1', false);
  const form = await asked[0]!.formData();
  expect(JSON.parse(form.get('args') as string)).toEqual([
    { attachments: [{ $file: 0 }] },
    null,
    'draft-1',
    false,
  ]);
  expect(await (form.get('file0') as File).text()).toBe('%PDF');
});

test('the Mailroom’s refusal fails the call with its reason, as a refusal', async () => {
  worker(() => new Response('There is no such send.', { status: 409 }));
  const error = await failed(mailroom.cancelSend('gone'));
  expect([error.message, error.status, error.isRefused, error.isLapsed]).toEqual([
    'There is no such send.',
    409,
    true,
    undefined,
  ]);
});

test('the Worker’s refusal of a call it couldn’t read, from another origin or with no sign-in, is a refusal', async () => {
  const refusals = [
    new Response('That isn’t a wait.', { status: 400 }),
    new Response('Forbidden', { status: 403, headers: { 'WWW-Authenticate': 'Bearer' } }),
    // Its own 401, which says Access isn't in front of it, asks for no bearer token.
    new Response('Sign in through Cloudflare Access.', { status: 401 }),
  ];
  const answers = [...refusals];
  worker(() => answers.shift()!);
  for (const { status } of refusals) {
    const error = await failed(mailroom.accounts());
    expect([error.status, error.isRefused, error.isLapsed]).toEqual([status, true, undefined]);
  }
});

test('Access’s answer to a lapsed sign-in fails the call as a lapse, never as its answer or a refusal', async () => {
  worker(
    () =>
      new Response('{"error":"invalid_token"}', {
        status: 401,
        headers: {
          'Content-Type': 'application/json',
          'WWW-Authenticate': 'Bearer realm="OAuth", error="invalid_token"',
        },
      }),
  );
  const ref = { account: 'personal', path: 'Drafts', uidValidity: 7, uid: 1 };
  const error = await failed(mailroom.send(ref, undefined, 0, 'press-1'));
  expect([error.status, error.isLapsed, error.isRefused]).toEqual([401, true, false]);
});

test('Access’s redirect to its sign-in page is never followed, and fails the call as a lapse', async () => {
  // What `fetch` resolves with for a redirect it didn't follow, which Bun can't make.
  const redirected = {
    ok: false,
    status: 0,
    type: 'opaqueredirect',
    headers: new Headers(),
    text: () => Promise.resolve(''),
  } as unknown as Response;
  const asked = worker(() => redirected);
  const error = await failed(mailroom.accounts());
  expect(asked[0]!.redirect).toBe('manual');
  expect([error.status, error.isLapsed, error.isRefused]).toEqual([undefined, true, false]);
});

test('a failure of Cloudflare’s fails the call with no refusal, since it may have run', async () => {
  worker(() => new Response('Durable Object is overloaded.', { status: 503 }));
  const error = await failed(mailroom.accounts());
  expect([error.message, error.status, error.isRefused]).toEqual([
    'Durable Object is overloaded.',
    503,
    false,
  ]);
});

test('nothing else that leaves open whether the call ran, or asks to be asked later, is a refusal', async () => {
  const answers = [
    // A platform's error page.
    new Response('<html>Bad gateway</html>', { status: 502 }),
    // A rate-limiting rule in front of the Worker.
    new Response('Too many requests.', { status: 429 }),
    // An answer whose body never came whole.
    new Response('{"items":', { status: 200 }),
  ];
  worker(() => {
    const answer = answers.shift();
    // Then no answer comes at all.
    if (!answer) throw new TypeError('Load failed');
    return answer;
  });
  const marks = [];
  for (let call = 0; call < 4; call++) {
    const { status, isRefused } = await failed(mailroom.accounts());
    marks.push([status, isRefused]);
  }
  expect(marks).toEqual([
    [502, false],
    [429, false],
    [undefined, false],
    [undefined, undefined],
  ]);
});
