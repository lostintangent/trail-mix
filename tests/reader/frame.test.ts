import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Browser, Page } from 'playwright';
import { forwardOf, withForward } from '../../src/features/composer/core/forward.ts';
import { renderMarkdown } from '../../src/features/composer/core/markdown.ts';
import {
  frameDocument,
  HELD,
  NARROW_INSET,
  type FrameLook,
} from '../../src/features/reader/core/frame.ts';
import {
  BROWSERS,
  corpus,
  framesShown,
  launch,
  serveCanary,
  serveHarness,
  type Canary,
  type Harness,
} from './browsers.ts';
import type { Result, Shown } from './harness/main.tsx';

/**
 * Hostile and real-world mail, rendered in the reader's real frame in real browsers: Chromium for
 * desktops and WebKit for iPhones. A canary on another origin stands in for every remote host, and
 * hostile mail calls `parent.__pwned` if any of its script ever runs, so each test observes what
 * the frame did rather than reading the sanitizer's configuration.
 */

let harness: Harness;
let canary: Canary;
let hostile: { name: string; html: string }[];
let real: { name: string; html: string }[];
let trackers: { name: string; html: string; keep: string[]; track: string[]; kept: number }[];

beforeAll(async () => {
  canary = serveCanary();
  harness = await serveHarness();
  let pixels;
  [hostile, real, pixels] = await Promise.all([
    corpus('hostile', canary),
    corpus('real', canary),
    corpus('trackers', canary),
  ]);
  trackers = pixels.map((mail) => ({ ...mail, ...addresses(mail.html) }));
}, 60_000);

afterAll(() => {
  harness.stop();
  canary.stop();
});

for (const type of BROWSERS) {
  describe(type.name(), () => {
    let browser: Browser;
    beforeAll(async () => {
      browser = await launch(type);
    }, 30_000);
    afterAll(() => browser.close());

    // Each wall holds alone, so a flaw in one is never enough. `frame` skips the sanitizer, and
    // `sanitizer` writes its markup into a frame with no sandbox and no content security policy.
    for (const walls of ['both', 'frame', 'sanitizer'] as const) {
      describe(`hostile mail, before its sender is allowed, walls: ${walls}`, () => {
        let seen: Observation;
        beforeAll(async () => {
          seen = await observe(
            browser,
            hostile.map(({ html }) => ({ html, images: 'blocked', parts: HOSTILE_PARTS, walls })),
          );
        }, 30_000);

        test('runs no script', () => {
          expect(seen.pwned).toEqual([]);
          expect(seen.dialogs).toEqual([]);
        });

        test('submits no form and loads nothing, even when every control is clicked', () => {
          expect(seen.canary).toEqual([]);
          expect(seen.elsewhere).toEqual([]);
          expect(seen.proxied).toEqual([]);
          // The proxy serves any public image to the member, so the frame's policy is what keeps a
          // message from reaching it, or its parts, before its sender is allowed.
          if (walls === 'frame') expect(seen.parts).toEqual([]);
        });
      });
    }

    describe('hostile mail, once its sender is allowed', () => {
      let seen: Observation;
      beforeAll(async () => {
        seen = await observe(
          browser,
          hostile.map(({ html }) => ({ html, images: 'allowed', parts: HOSTILE_PARTS })),
        );
      }, 30_000);

      test('still runs no script', () => {
        expect(seen.pwned).toEqual([]);
        expect(seen.dialogs).toEqual([]);
      });

      test('loads images only through the proxy, and nothing else at all', () => {
        expect(seen.canary).toEqual([]);
        expect(seen.elsewhere).toEqual([]);
        const proxied = seen.proxied.map((url) => new URL(url).pathname);
        for (const path of ['/img.png', '/protocol-relative.png', '/body-background.png'])
          expect(proxied).toContain(path);
        for (const path of ['/table-background.png', '/td-background.png', '/srcset-1x.png'])
          expect(proxied).toContain(path);
        expect(proxied.some((path) => /^\/(srcset|picture-source)/.test(path))).toBe(true);
        // Fonts, stylesheets, scripts and media never load, not even through the proxy.
        expect(
          proxied.filter((path) => /\.(css|woff2?|js|mp4|mp3|vtt|htc|xml)$/.test(path)),
        ).toEqual([]);
      });

      test('loads every lazy image at once, so scrolling reports nothing', () => {
        expect(seen.proxied.map((url) => new URL(url).pathname)).toContain('/lazy.png');
      });
    });

    describe('links', () => {
      test('open in a new tab, with no opener, referrer or ping', async () => {
        const links = hostile.find(({ name }) => name === 'links.html')?.html ?? '';
        const page = await browser.newPage();
        await show(page, [{ html: links, images: 'blocked' }]);
        const frame = page.frames()[1];
        for (const id of ['ping', 'top', 'opener']) {
          const [popup] = await Promise.all([
            page.waitForEvent('popup'),
            frame?.locator(`#${id}`).click(),
          ]);
          await popup.waitForLoadState();
          expect(await popup.evaluate(() => window.opener === null)).toBe(true);
          await popup.close();
        }
        expect(page.url()).toStartWith(harness.origin);
        expect(canary.hits).toEqual(
          ['/link', '/top', '/opener'].map((path) => ({ path, referer: null })),
        );
        await page.close();
      });
    });

    describe('the frame', () => {
      test('keeps the message’s styles inside it', async () => {
        const leaks = hostile.find(({ name }) => name === 'style-leaks.html')?.html ?? '';
        const page = await browser.newPage();
        await page.goto(harness.origin);
        await page.evaluate(() => {
          const marker = document.createElement('p');
          marker.id = 'outside';
          marker.textContent = 'Outside the message';
          document.body.insertBefore(marker, document.body.firstChild);
        });
        await show(page, [{ html: leaks, images: 'blocked' }], false);
        expect(await page.locator('#outside').isVisible()).toBe(true);
        expect(await page.locator('#outside').evaluate((p) => getComputedStyle(p).color)).not.toBe(
          'rgb(255, 0, 0)',
        );
        const box = await page.locator('#outside').boundingBox();
        const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id, {
          x: (box?.x ?? 0) + 2,
          y: (box?.y ?? 0) + 2,
        });
        expect(hit).toBe('outside');
        await page.close();
      });

      test('holds back a sender’s images in their places, drawn quietly, until they’re allowed, and drops a pixel', async () => {
        const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
        const remote = (name: string) => `${canary.origin}/held/${name}.png`;
        const html = [
          `<img src="${remote('masthead')}" width="640" height="140" alt="Kernel Weekly">`,
          // Protocol-relative, which a browser reads as remote too.
          `<img src="//${canary.host}/held/wide.png" width="300" alt="wide">`,
          `<img src="${remote('tall')}" height="40" alt="tall">`,
          `<p>A line with <img src="${remote('icon')}" alt="an icon"> in it.</p>`,
          `<img src="${remote('pixel')}" width="1" height="1" alt="">`,
        ].join('');
        // Each image's box, whether it drew a picture of its own, and whether it's held back.
        const images = () =>
          page.locator('iframe').evaluate((frame: HTMLIFrameElement) =>
            [...(frame.contentDocument?.images ?? [])].map((image) => {
              const { width, height } = image.getBoundingClientRect();
              return {
                alt: image.alt,
                size: `${Math.round(width)}x${Math.round(height)}`,
                drawn: image.complete && image.naturalWidth > 0,
                held: image.hasAttribute('data-tm-held'),
              };
            }),
          );
        await show(page, [{ html, images: 'blocked' }]);
        expect(await images()).toEqual([
          { alt: 'Kernel Weekly', size: '640x140', drawn: true, held: true },
          { alt: 'wide', size: '300x100', drawn: true, held: true },
          { alt: 'tall', size: '120x40', drawn: true, held: true },
          { alt: 'an icon', size: '20x20', drawn: true, held: true },
        ]);
        expect(canary.hits).toEqual([]);
        await show(page, [{ html, images: 'allowed' }]);
        expect((await images()).map(({ held }) => held)).toEqual([false, false, false, false]);
        await page.close();
      });

      // The iPhone app hands the sanitizer handles of its own scheme, which its web view answers,
      // and names them as the message's sources. Chromium gives such a URL no host to match, so it
      // refuses every handle, and only WebKit, the iPhone's engine, has one to load.
      test.skipIf(type.name() === 'chromium')(
        'loads the handles of a client’s own scheme that it names, and no other',
        async () => {
          const page = await browser.newPage();
          const asked: string[] = [];
          page.on('request', (request) => {
            if (request.url().startsWith('cid:')) asked.push(request.url());
          });
          const handles = [
            'cid://mail/0',
            'cid://mail/1',
            'cid://mail/0/more',
            'cid://other/0',
            'cid:logo@example.com',
          ];
          const html = handles.map((handle) => `<img src="${handle}" alt="">`).join('');
          const { start } = frameDocument({ html, sources: ['cid://mail/0'] }, LOOK);
          await page.goto(harness.origin);
          await page.evaluate((written) => {
            const frame = document.createElement('iframe');
            frame.sandbox.value = 'allow-same-origin';
            document.body.append(frame);
            frame.contentDocument?.write(written);
            frame.contentDocument?.close();
          }, start);
          await page.waitForFunction(() =>
            [...(document.querySelector('iframe')?.contentDocument?.images ?? [])].every(
              (image) => image.complete,
            ),
          );
          expect(asked).toEqual(['cid://mail/0']);
          await page.close();
        },
      );

      test('fits tables set at a desktop’s width to a phone’s, and shows them as sent on a desktop', async () => {
        const painted = real.find(({ name }) => name === 'painted-newsletter.html')?.html ?? '';
        const shown = async (width: number) => {
          const page = await browser.newPage({ viewport: { width, height: 800 } });
          await show(page, [{ html: painted, images: 'blocked' }]);
          const seen = await page.locator('iframe').evaluate((frame: HTMLIFrameElement) => ({
            frame: frame.offsetWidth,
            scaled: frame.style.transform !== '',
            sheet: Math.round(
              frame.contentDocument?.querySelector('table table')?.getBoundingClientRect().width ??
                0,
            ),
          }));
          await page.close();
          return seen;
        };
        const phone = await shown(390);
        expect(phone.scaled).toBe(false);
        expect(phone.sheet).toBeLessThanOrEqual(phone.frame);
        expect(await shown(900)).toMatchObject({ scaled: false, sheet: 600 });
      });

      test('gives a desktop digest’s text the width its tables’ spacing and insets take, on a phone', async () => {
        const digest = real.find(({ name }) => name === 'digest.html')?.html ?? '';
        const shown = async (width: number) => {
          const page = await browser.newPage({ viewport: { width, height: 800 } });
          await show(page, [{ html: digest, images: 'blocked' }]);
          const seen = await page.locator('iframe').evaluate((frame: HTMLIFrameElement) => ({
            frame: frame.offsetWidth,
            heading: frame.contentDocument?.querySelector('h2')?.getBoundingClientRect().width,
          }));
          await page.close();
          return seen;
        };
        // Five tables deep, in a cell set 30 pixels in at each side.
        const phone = await shown(390);
        expect(phone.heading).toBe(phone.frame - 2 * NARROW_INSET);
        // A desktop keeps every table's spacing and the cell's inset.
        expect((await shown(900)).heading).toBeLessThan(600 - 2 * 30);
      });

      test('keeps the gaps that draw a grid between painted cells, on a phone', async () => {
        const grid = `<table bgcolor="#888888" width="100%"><tr>
          <td bgcolor="#ffffff">Day</td><td bgcolor="#ffffff">Miles</td></tr></table>`;
        const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
        await show(page, [{ html: grid, images: 'blocked' }]);
        const gap = await page.locator('iframe').evaluate((frame: HTMLIFrameElement) => {
          const [day, miles] = [...(frame.contentDocument?.querySelectorAll('td') ?? [])];
          return (
            (miles?.getBoundingClientRect().left ?? 0) - (day?.getBoundingClientRect().right ?? 0)
          );
        });
        expect(gap).toBeGreaterThan(0);
        await page.close();
      });

      test('keeps a phone’s narrow rules while it widens the frame to scale wider mail', async () => {
        // Set at 600 pixels and laid out fixed, so it can't narrow, in a cell set 32 pixels in at
        // each side.
        const statement =
          real.find(({ name }) => name === 'fixed-layout-inset-statement.html')?.html ?? '';
        const fitted = (page: Page) =>
          page.locator('iframe').evaluate((frame: HTMLIFrameElement) => {
            const document = frame.contentDocument as Document;
            return {
              scale: Number(/scale\((.+)\)/.exec(frame.style.transform)?.[1] ?? 1),
              overflows: document.documentElement.scrollWidth > frame.offsetWidth + 1,
              inset: getComputedStyle(document.querySelector('td') as Element).paddingLeft,
            };
          });
        // A phone measures it 600 pixels and both narrow insets wide, and scales it to fit.
        const phone = { scale: 390 / (600 + 2 * NARROW_INSET), overflows: false, inset: '12px' };
        const desktop = { scale: 1, overflows: false, inset: '32px' };
        const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
        await show(page, [{ html: statement, images: 'blocked' }]);
        expect(await fitted(page)).toEqual(phone);
        // A Duo unfolding past 600 pixels, and folding again.
        for (const [width, fits] of [
          [768, desktop],
          [390, phone],
        ] as const) {
          await page.setViewportSize({ width, height: 800 });
          for (let frame = 0; frame < 3; frame++) {
            await page.evaluate(() => new Promise(requestAnimationFrame));
          }
          expect({ width, ...(await fitted(page)) }).toEqual({ width, ...fits });
        }
        await page.close();
      });

      test('scales wider mail to exactly the reader’s width, leaving no pixel to scroll sideways', async () => {
        // 624 pixels wide on a phone, which 322 / 624 scales back to a hair over 322.
        const statement =
          real.find(({ name }) => name === 'fixed-layout-inset-statement.html')?.html ?? '';
        const shown = async (width: number) => {
          const page = await browser.newPage({ viewport: { width, height: 800 } });
          await show(page, [{ html: statement, images: 'blocked' }]);
          const seen = await page.locator('iframe').evaluate((frame: HTMLIFrameElement) => {
            const reader = frame.parentElement?.parentElement as HTMLElement;
            return { reader: reader.clientWidth, sheet: reader.scrollWidth };
          });
          await page.close();
          return seen;
        };
        expect(await shown(322)).toEqual({ reader: 322, sheet: 322 });
        // Below half its width, it stays at half size and scrolls.
        expect(await shown(280)).toEqual({ reader: 280, sheet: 312 });
      });

      test('scales a table laid out fixed as sent, rather than narrowing it to cut its cells off', async () => {
        // As sent, and without the minimum width that kept it from narrowing.
        for (const { name, html } of real.filter(({ name }) =>
          name.startsWith('fixed-layout-statement'),
        )) {
          for (const width of [280, 322, 366, 390, 600, 768]) {
            const seen = await fitAt(browser, html, width);
            // As a 600 pixel table does: scaled to the reader, or to half size below 300 pixels. The
            // transform keeps six digits of its scale.
            const scale = Math.max(0.5, Math.min(1, seen.reader / 600));
            const rounded = (scale: number) => Math.round(scale * 1e4) / 1e4;
            expect({ name, width, ...seen, scale: rounded(seen.scale) }).toEqual({
              name,
              width,
              reader: seen.reader,
              sheet: Math.max(seen.reader, 600 * scale),
              scale: rounded(scale),
              table: 600,
              cut: [],
            });
          }
        }
      }, 30_000);

      test('wraps a table set in pixels at full size on a phone, though it sets a minimum width', async () => {
        // A statement, and a receipt of percentage columns, each held at 600 pixels as sent.
        const held = ['fixed-width-statement.html', 'percent-column-receipt.html'];
        for (const { name, html } of real.filter(({ name }) => held.includes(name))) {
          for (const width of [280, 322, 366, 390]) {
            const { reader, sheet, scale, table, cut } = await fitAt(browser, html, width);
            expect({ name, width, sheet, scale, within: table <= reader, cut }).toEqual({
              name,
              width,
              sheet: reader,
              scale: 1,
              within: true,
              cut: [],
            });
          }
          // A wider host shows it as sent.
          for (const width of [600, 768]) {
            const { reader, sheet, table, cut } = await fitAt(browser, html, width);
            expect({ name, width, sheet, table, cut }).toEqual({
              name,
              width,
              sheet: reader,
              table: 600,
              cut: [],
            });
          }
        }
      }, 30_000);

      test('scales a table whose numbers won’t wrap only as far as they take, on a phone', async () => {
        const { html } = real.find(({ name }) => name === 'nowrap-transactions.html')!;
        for (const width of [280, 322, 366, 390, 600, 768]) {
          const { reader, sheet, cut } = await fitAt(browser, html, width);
          expect({ width, sheet, cut }).toEqual({ width, sheet: reader, cut: [] });
        }
        // Its descriptions wrap, so it scales to about nine tenths rather than to 322 / 600.
        expect((await fitAt(browser, html, 322)).scale).toBeGreaterThan(0.85);
      }, 30_000);

      test('breaks a run longer than any word, so it never widens a digest past the frame', async () => {
        const fitted = (page: Page) =>
          page.locator('iframe').evaluate((frame: HTMLIFrameElement) => {
            const root = frame.contentDocument?.documentElement;
            const thumbnail = frame.contentDocument?.querySelector('img[alt=Diagram]');
            return {
              scaled: frame.style.transform !== '',
              overflows: (root?.scrollWidth ?? Infinity) > frame.offsetWidth + 1,
              thumbnail:
                (thumbnail?.getBoundingClientRect().right ?? Infinity) <= frame.offsetWidth,
            };
          });
        const fits = { scaled: false, overflows: false, thumbnail: true };
        // As sent, and with every table's spacing set to none.
        for (const { name, html } of real.filter(({ name }) => name.startsWith('narrow-digest'))) {
          for (const width of [280, 322, 366, 390, 600, 768]) {
            const page = await browser.newPage({ viewport: { width, height: 800 } });
            await show(page, [{ html, images: 'blocked' }]);
            expect({ name, width, ...(await fitted(page)) }).toEqual({ name, width, ...fits });
            // A phone unfolding past 600 pixels fits it again.
            if (width === 390) {
              await page.setViewportSize({ width: 768, height: 800 });
              // The frame refits in the frame after it hears the resize, and again as its own
              // document narrows.
              for (let frame = 0; frame < 3; frame++) {
                await page.evaluate(() => new Promise(requestAnimationFrame));
              }
              expect({ name, width: 768, ...(await fitted(page)) }).toEqual({
                name,
                width: 768,
                ...fits,
              });
            }
            await page.close();
          }
        }
      }, 30_000);

      test('reads a run across the inline elements it crosses, and keeps every word whole', async () => {
        const run = 'HA'.repeat(10);
        const unsubscribe = `<td>You are receiving this because you signed up for Trail Notes.</td>
          <td><a href="https://example.com/u">Unsubscribe</a></td>`;
        const page = await browser.newPage({ viewport: { width: 280, height: 800 } });
        await show(page, [
          {
            html: `<table width="100%"><tr><td><a href="https://example.com/c"><b>${run}</b>${run}<span>${run}</span></a></td>${unsubscribe}</tr></table>`,
            images: 'blocked',
          },
          // A run in a cell that holds a table leaves the table's words their width.
          {
            html: `<table width="100%"><tr><td>${run.repeat(4)}<table width="100%"><tr>${unsubscribe}</tr></table></td></tr></table>`,
            images: 'blocked',
          },
        ]);
        const shown = await page.locator('iframe').evaluateAll((frames: HTMLIFrameElement[]) =>
          frames.map((frame) => {
            const document = frame.contentDocument as Document;
            const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            const broken: string[] = [];
            for (let text = walker.nextNode(); text; text = walker.nextNode()) {
              for (const word of (text as Text).data.matchAll(/\w+/g)) {
                if (word[0].startsWith('HA')) continue;
                const range = document.createRange();
                range.setStart(text, word.index);
                range.setEnd(text, word.index + word[0].length);
                const lines = new Set(
                  [...range.getClientRects()]
                    .filter(({ width }) => width > 0)
                    .map(({ top }) => Math.round(top)),
                );
                if (lines.size > 1) broken.push(word[0]);
              }
            }
            return {
              scaled: frame.style.transform !== '',
              overflows: document.documentElement.scrollWidth > frame.offsetWidth + 1,
              broken,
            };
          }),
        );
        expect(shown[0]).toEqual({ scaled: false, overflows: false, broken: [] });
        expect(shown[1]?.broken).toEqual([]);
        await page.close();
      });

      test('stops growing when the message is sized by the frame itself', async () => {
        const tall = hostile.find(({ name }) => name === 'frame-height.html')?.html ?? '';
        const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
        await show(page, [{ html: tall, images: 'blocked' }]);
        await page.waitForTimeout(500);
        const height = await page
          .locator('iframe')
          .evaluate((frame: HTMLIFrameElement) => frame.offsetHeight);
        expect(height).toBeLessThanOrEqual(600 * 3);
        await page.close();
      });
    });

    describe('real-world mail', () => {
      let seen: Observation;
      let page: Page;
      beforeAll(async () => {
        page = await browser.newPage({ viewport: { width: 900, height: 900 } });
        seen = await observe(
          browser,
          real.map(({ name, html }): Shown => ({
            html,
            images: 'blocked',
            parts: name === 'receipt.html' ? { 'logo@shop.example.com': RECEIPT_LOGO } : {},
          })),
          page,
        );
      }, 30_000);
      afterAll(() => page.close());

      test('loads nothing remote before its sender is allowed', () => {
        expect(seen.canary).toEqual([]);
        expect(seen.elsewhere).toEqual([]);
        expect(seen.proxied).toEqual([]);
      });

      test('shows inline images from the message’s own parts', async () => {
        expect(seen.parts).toEqual([RECEIPT_LOGO]);
        const receipt = real.findIndex(({ name }) => name === 'receipt.html');
        const logo = await page
          .locator(`[data-mail="${receipt}"] iframe`)
          .evaluate((frame: HTMLIFrameElement) => {
            const image = [...(frame.contentDocument?.images ?? [])].find(
              ({ alt }) => alt === 'Trail Supply',
            );
            return (
              image && {
                path: new URL(image.src).pathname,
                drawn: image.complete && image.naturalWidth > 0,
              }
            );
          });
        expect(logo).toEqual({ path: RECEIPT_LOGO, drawn: true });
      });

      for (const [name, expected] of Object.entries(REAL)) {
        test(`${name}: ${expected.quoted ? 'folds its quote' : 'folds nothing'}`, async () => {
          const index = real.findIndex((mail) => mail.name === name);
          const frame = page.frameLocator(`[data-mail="${index}"] iframe`);
          expect(await frame.getByText(expected.reply).first().isVisible()).toBe(true);
          if (expected.quoted) {
            expect(await frame.getByText(expected.quoted).first().isVisible()).toBe(false);
          }
          expect(seen.results[index]?.quote).toBe(Boolean(expected.quoted));
        });
      }

      test('stays on light paper only when it asks to, and otherwise follows the theme', () => {
        const light = real.filter((_, index) => seen.results[index]?.paper === 'light');
        expect(light.map(({ name }) => name)).toEqual(['light-only.html']);
      });
    });

    describe('a forward Trail Mix wrote', () => {
      const note = 'Over to you, Rae.';
      const original = 'The cabin is booked for Friday.';
      const red = 'rgb(255, 0, 0)';
      let page: Page;
      let results: Result[];
      beforeAll(async () => {
        // The original's own style sheet says what it can of the page around it.
        const html = withForward(
          { text: note, html: renderMarkdown(note) },
          forwardOf({
            from: { name: 'Jonas', email: 'jonas@example.com' },
            to: [{ email: 'ada@example.com' }],
            cc: [],
            subject: 'The cabin',
            messageId: '<cabin@example.com>',
            references: [],
            html: `<html><head><style>html, body, div, p { color: ${red} !important; font-size: 30px }</style></head><body><p>${original}</p></body></html>`,
            headers: [['Date', 'Mon, 9 Nov 2026 10:00:00 +0000']],
            attachments: [],
          }),
        ).html;
        page = await browser.newPage({ viewport: { width: 900, height: 900 } });
        results = await show(page, [
          { html, images: 'blocked', forward: true },
          { html, images: 'blocked' },
        ]);
      }, 30_000);
      afterAll(() => page.close());

      const frame = (index: number) => page.frameLocator(`[data-mail="${index}"] iframe`);
      const colorOf = (index: number, text: string) =>
        frame(index)
          .getByText(text)
          .evaluate((element) => getComputedStyle(element).color);

      test('folds whole under the member’s note when the conversation holds the original', async () => {
        expect(await frame(0).getByText(note).isVisible()).toBe(true);
        expect(await frame(0).getByText('Forwarded message').isVisible()).toBe(false);
        expect(await frame(0).getByText(original).isVisible()).toBe(false);
        expect(results[0]?.quote).toBe(true);
      });

      test('shows whole otherwise, and the original’s styles reach nothing but the original', async () => {
        expect(await frame(1).getByText('Forwarded message').isVisible()).toBe(true);
        expect(await frame(1).getByText(original).isVisible()).toBe(true);
        expect(results[1]?.quote).toBe(false);
        expect(await colorOf(1, original)).toBe(red);
        expect(await colorOf(1, note)).not.toBe(red);
        expect(await colorOf(1, 'Forwarded message')).not.toBe(red);
      });
    });

    describe('tracking pixels', () => {
      const shown = (images: Shown['images']) => trackers.map(({ html }) => ({ html, images }));
      let allowed: Observation;
      let blocked: Observation;
      // How many images each message's frame holds back until its sender's images are allowed.
      let held: number[];
      beforeAll(async () => {
        allowed = await observe(browser, shown('allowed'));
        const page = await browser.newPage();
        blocked = await observe(browser, shown('blocked'), page);
        held = await page.evaluate(
          (mark) =>
            [...document.querySelectorAll<HTMLIFrameElement>('[data-mail] iframe')].map(
              (frame) => frame.contentDocument?.querySelectorAll(`img[${mark}]`).length ?? -1,
            ),
          HELD,
        );
        await page.close();
      }, 30_000);

      test('load nothing, while every other image loads once its sender is allowed', () => {
        expect(allowed.canary).toEqual([]);
        expect(allowed.elsewhere).toEqual([]);
        expect([...new Set(allowed.proxied)].sort()).toEqual(
          trackers.flatMap(({ keep }) => keep).sort(),
        );
      });

      test('are counted once each, whether or not images are allowed', () => {
        const counts = trackers.map(({ track }) => track.length);
        expect(allowed.results.map((result) => result.trackers)).toEqual(counts);
        expect(blocked.results.map((result) => result.trackers)).toEqual(counts);
      });

      test('are never held back, nor their copies, so what is held back loads once allowed', () => {
        expect(held).toEqual(trackers.map(({ kept }) => kept));
      });

      test('hold no place, while copies of their address keep the places they state', async () => {
        // A copy of a pixel's address keeps its place, so the message lays out as it would with no
        // pixel there to copy, and so with nothing to keep its other images from loading.
        const spacers = trackers.find(({ name }) => name === 'spacers.html')?.html ?? '';
        const alone = spacers.replace(/<img [^>]*width="1" height="1"[^>]*>/, '');
        expect(alone).not.toBe(spacers);
        const page = await browser.newPage();
        await show(
          page,
          [spacers, alone].map((html) => ({ html, images: 'allowed' as const })),
        );
        const [copied, original] = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLIFrameElement>('[data-mail] iframe')].map((frame) =>
            [...(frame.contentDocument?.querySelectorAll('td') ?? [])].map((cell) => {
              const { x, y, width, height } = cell.getBoundingClientRect();
              return { x, y, width, height };
            }),
          ),
        );
        await page.close();
        expect(original).toHaveLength(7);
        expect(copied).toEqual(original);
      });

      test('leave nothing to say is hidden when they were a message’s only remote images', () => {
        expect(blocked.proxied).toEqual([]);
        expect(blocked.canary).toEqual([]);
        expect(
          Object.fromEntries(
            trackers.map(({ name }, i) => [name, blocked.results[i]?.blockedImages]),
          ),
        ).toEqual({
          'copies.html': true,
          'hidden.html': true,
          'only-pixels.html': false,
          'picture.html': true,
          'services.html': true,
          'sized.html': true,
          // Its spacers keep their places but never load, so allowing the sender changes nothing.
          'spacers.html': false,
        });
      });
    });
  });
}

/**
 * The remote addresses a message of the trackers corpus names, apart, as the corpus marks them:
 * each with "keep" in it must load once images are allowed, and every other is a tracker. An
 * address is what a server is asked for, so a fragment makes no other. `kept` counts the images
 * that load from a "keep" address.
 */
function addresses(html: string): { keep: string[]; track: string[]; kept: number } {
  const urls = new Set(
    (html.match(/https?:\/\/[^\s"'()<>]+/g) ?? []).map((written) => {
      const url = new URL(written.replaceAll('&amp;', '&'));
      url.hash = '';
      return url.href;
    }),
  );
  return {
    keep: [...urls].filter((url) => url.includes('keep')),
    track: [...urls].filter((url) => !url.includes('keep')),
    kept: (html.match(/<img\b[^>]*>/g) ?? []).filter((image) => image.includes('keep')).length,
  };
}

/** Hostile mail's one part, so a `cid:` can lead a list of candidates the sanitizer keeps. */
const HOSTILE_PARTS = { 'logo@hostile.example': '/messages/demo/INBOX/1/9/1' };

/** Where the receipt's inline logo is served, as one of its parts. */
const RECEIPT_LOGO = '/messages/demo/INBOX/1/7/2';

/** A frame's look, for tests that write the frame's document themselves, as a client of it does. */
const LOOK: FrameLook = {
  colorScheme: 'light',
  paper: 'white',
  ink: 'black',
  link: 'blue',
  lightInk: 'black',
  lightLink: 'blue',
  font: '16px/1.5 serif',
  monospace: 'monospace',
  quotes: 'shown',
};

/** What each real-world message shows, and hides behind its quote fold. */
const REAL: Record<string, { reply: string; quoted?: string }> = {
  'apple-mail-reply.html': {
    reply: 'See you at the trailhead',
    quoted: 'Shall we hike on Saturday',
  },
  'dark-scheme.html': { reply: 'Permit 2026-0417 covers two nights' },
  'digest.html': { reply: 'Color Selection' },
  'fixed-layout-inset-statement.html': {
    reply: 'Your January statement for the account ending 7730',
  },
  'fixed-layout-statement.html': { reply: 'Opening balance' },
  'fixed-layout-statement-no-min-width.html': { reply: 'Opening balance' },
  'fixed-width-statement.html': { reply: 'Your December statement for the account ending 4821' },
  'forward.html': { reply: 'Park at the north lot' },
  'github-notification.html': { reply: 'Should a loop allow a short road walk' },
  'gmail-reply.html': {
    reply: 'Thursday works for me',
    quoted: 'Are you free for lunch',
  },
  'inline-reply.html': { reply: 'Should I bring the projector' },
  'navy-desk.html': { reply: 'A phone that moves from Wi-Fi' },
  'newsletter.html': { reply: 'The north ridge loop' },
  'nowrap-transactions.html': { reply: 'Transfer from savings' },
  'light-only.html': { reply: 'Should two-digit years' },
  'narrow-digest.html': { reply: 'This week: what QUIC changed' },
  'narrow-digest-unspaced.html': { reply: 'This week: what QUIC changed' },
  'outlook-desktop-reply.html': {
    reply: 'Approved. Please go ahead',
    quoted: 'Can you approve purchase order',
  },
  'outlook-mobile-reply.html': {
    reply: 'The hut has room for four',
    quoted: 'Is there still room at the hut',
  },
  'outlook-web-reply.html': {
    reply: 'The quarterly numbers are attached',
    quoted: 'Could you send over the quarterly numbers',
  },
  'painted-newsletter.html': { reply: 'Warm when wet' },
  'pasted-colors.html': { reply: 'Bring a headlamp' },
  'percent-column-receipt.html': { reply: 'Carbon trekking poles' },
  'plain-html.html': { reply: 'The cabin is booked' },
  'receipt.html': { reply: 'Trail runners, size 42' },
  'tinted-reply.html': { reply: 'See you at the trailhead' },
  'thunderbird-reply.html': {
    reply: 'The patch looks right',
    quoted: 'Here is the patch',
  },
  'zoho-reply.html': {
    reply: 'The invoice is paid',
    quoted: 'Invoice 2026-114 is due',
  },
};

type Observation = {
  results: Result[];
  /** Calls hostile script made, and dialogs it opened. */
  pwned: string[];
  dialogs: string[];
  /** Paths requested from the canary, which stands in for every remote host. */
  canary: string[];
  /** Network requests to any origin other than the harness and the canary. */
  elsewhere: string[];
  proxied: string[];
  parts: string[];
};

/** Shows messages, then pokes at them as a reader might, and records everything they caused. */
async function observe(browser: Browser, mails: Shown[], page?: Page): Promise<Observation> {
  const own = page ?? (await browser.newPage());
  const elsewhere: string[] = [];
  const dialogs: string[] = [];
  own.on('request', (request) => {
    // Only a request that reaches the network can tell anyone anything.
    const url = request.url();
    const network = /^(https?|wss?|ftp):/i.test(url);
    if (network && !url.startsWith(harness.origin) && !url.startsWith(canary.origin)) {
      elsewhere.push(url);
    }
  });
  own.on('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  own.on('popup', (popup) => void popup.close());

  const results = await show(own, mails);
  await poke(own);
  // Long enough for a one-second refresh, an animation and any late load.
  await own.waitForTimeout(1_500);

  const observation = {
    results,
    pwned: await own.evaluate(() => window.pwned),
    dialogs,
    canary: canary.hits.map(({ path }) => path),
    elsewhere,
    proxied: [...harness.proxied],
    parts: [...harness.parts],
  };
  if (!page) await own.close();
  return observation;
}

/** Shows messages in the harness and waits until every frame is sized. */
async function show(page: Page, mails: Shown[], navigate = true): Promise<Result[]> {
  canary.hits.length = 0;
  harness.proxied.length = 0;
  harness.parts.length = 0;
  if (navigate) await page.goto(harness.origin);
  const results = await page.evaluate((shown) => window.show(shown), mails);
  await framesShown(page, mails.length);
  return results;
}

/**
 * How the reader fits a message on a page `width` pixels wide: the reader's width and what it
 * scrolls, the frame's scale, the width of its table set at 600 pixels, and the text of each cell
 * that cuts its content off.
 */
async function fitAt(browser: Browser, html: string, width: number) {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  await show(page, [{ html, images: 'blocked' }]);
  const seen = await page.locator('iframe').evaluate((frame: HTMLIFrameElement) => {
    const document = frame.contentDocument as Document;
    const reader = frame.parentElement?.parentElement as HTMLElement;
    return {
      reader: reader.clientWidth,
      sheet: reader.scrollWidth,
      scale: Number(/scale\((.+)\)/.exec(frame.style.transform)?.[1] ?? 1),
      table: document.querySelector('table[width="600"]')?.getBoundingClientRect().width ?? 0,
      cut: [...document.querySelectorAll('th, td')]
        .filter((cell) => cell.scrollWidth > cell.clientWidth)
        .map((cell) => cell.textContent),
    };
  });
  await page.close();
  return seen;
}

/**
 * Scrolls through every message, hovers over it, and clicks every control that could submit a
 * form or follow a scripted link. Links to remote pages are left alone: following one is the
 * reader's choice, which the links test covers.
 */
async function poke(page: Page) {
  const messages = page.frames().filter((frame) => frame.parentFrame() === page.mainFrame());
  for (const frame of messages) {
    const element = await frame.frameElement();
    await element.scrollIntoViewIfNeeded({ timeout: 1_000 });
    const box = await element.boundingBox();
    if (box) await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 50));
    const controls = frame.locator(
      'button, input[type=submit], input[type=image], [href^="javascript" i], [href^=" javascript" i], [href^="java"], [href^="data:"], [href^="vbscript"], #svg-link, #js-area',
    );
    for (const control of await controls.all()) {
      await control.click({ force: true, timeout: 1_000, noWaitAfter: true }).catch(() => {});
    }
  }
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
}
