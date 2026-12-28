import { expect, test } from 'bun:test';
import { FIRST_PART, frameDocument, markNarrow, type FrameLook } from './frame.ts';

const look: FrameLook = {
  colorScheme: 'light',
  paper: 'white',
  ink: 'black',
  link: 'blue',
  lightInk: 'black',
  lightLink: 'blue',
  font: '16px/1.5 serif',
  monospace: 'monospace',
  quotes: 'folded',
};

const mail = (html: string) => ({ html, sources: [] });

/** A paragraph of about 50 characters, repeated to `size`. */
const paragraphs = (size: number) =>
  '<p>A paragraph of the long middle, at its own pace.</p>'.repeat(Math.ceil(size / 50));

test('short mail is written whole, in one part', () => {
  const { start, rest } = frameDocument(mail('<p>Lunch on Thursday?</p>'), look);
  expect(start).toEndWith('<body><p>Lunch on Thursday?</p></body></html>');
  expect(rest).toBe('');
});

test('long mail is cut at the first tag past its first part, and the parts make the whole', () => {
  const html = `<p>The start.</p>${paragraphs(FIRST_PART * 4)}<p>The end.</p>`;
  const { start, rest } = frameDocument(mail(html), look);
  const body = start.slice(start.indexOf('<body>') + '<body>'.length);
  expect(body.length).toBeGreaterThanOrEqual(FIRST_PART);
  expect(body.length).toBeLessThan(FIRST_PART + 60);
  expect(rest).toStartWith('<');
  expect(rest).toEndWith('<p>The end.</p></body></html>');
  expect(body + rest).toBe(`${html}</body></html>`);
});

test('long mail is cut past every style it sets, so its start shows styled as it stays', () => {
  const style = '<style>p { color: teal }</style>';
  const html = `${paragraphs(FIRST_PART * 1.5)}${style}${paragraphs(FIRST_PART * 3)}`;
  const { start, rest } = frameDocument(mail(html), look);
  expect(start).toContain(style);
  expect(rest).not.toContain('<style');
  expect(rest).toStartWith('<');
});

test('long mail whose styles come late is written whole', () => {
  const html = `${paragraphs(FIRST_PART * 3)}<style>p { color: teal }</style><p>The end.</p>`;
  expect(frameDocument(mail(html), look).rest).toBe('');
});

test('a frame is narrow while its host is narrower than desktop mail, and stays so while it measures 0', () => {
  // A root as the DOM has it, keeping a set of attributes.
  const marks = new Set<string>();
  const root = {
    toggleAttribute: (name: string, force: boolean) => (
      force ? marks.add(name) : marks.delete(name),
      force
    ),
  } as unknown as Element;
  const isNarrow = (available: number) => {
    markNarrow(root, available);
    return marks.size > 0;
  };
  // A host not yet laid out, a phone, one unfolding past 600, and folding again.
  expect([0, 599, 0, 600, 0, 390].map(isNarrow)).toEqual([false, true, true, false, false, true]);
});
