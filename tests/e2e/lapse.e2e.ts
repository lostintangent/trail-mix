import { afterAll, expect } from 'bun:test';
import { join } from 'node:path';
import { chromium, webkit, type Page, type Route } from 'playwright';
import { until } from '../until.ts';
import { goTo, reader, toast } from './helpers.ts';
import { RESULTS, SIZES, suite } from './suite.ts';

/**
 * A lapsed sign-in, end to end: Cloudflare Access answers the page's calls in the Worker's place,
 * as a 401 that asks for a bearer token or as a redirect to its sign-in. The page says so in one
 * toast that stays, keeps what's being written and the press of Send that waits on it, and once
 * the window that signs in again has landed, asks again at once, so the message goes exactly once.
 *
 * It runs in Chromium, and in WebKit, the engine of every iPhone browser: `E2E_ENGINE=webkit`.
 */

const ENGINE = process.env.E2E_ENGINE === 'webkit' ? webkit : chromium;
const app = suite({ vars: { DEV_MEMBER: `lapse-${Date.now()}@trailmix.test` }, engine: ENGINE });
// A test that fails leaves a screenshot of each page and what it showed, for CI to keep.
const { test } = app;

/** Every call the page makes to its Mailroom. */
const CALLS = '**/api/**';

/**
 * Access, as far as it answers a call with a redirect to its sign-in. WebKit's routes can't answer
 * with a redirect, so a call it answers goes on here instead, which the browser checks as it would
 * a call to another origin.
 */
const access = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: (request) => {
    const allowed = {
      'Access-Control-Allow-Origin': request.headers.get('Origin') ?? '*',
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'GET, POST',
      'Access-Control-Allow-Headers': request.headers.get('Access-Control-Request-Headers') ?? '*',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: allowed });
    return new Response(null, {
      status: 302,
      headers: {
        ...allowed,
        Location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/trail-mix',
      },
    });
  },
});
afterAll(() => access.stop(true));

/** How Access answers a call once the member's sign-in has lapsed. */
const LAPSES = [
  {
    lapse: 'a 401 that asks for a bearer token',
    sized: 'desktop',
    size: SIZES.desktop,
    answer: (route: Route) =>
      route.fulfill({
        status: 401,
        headers: { 'WWW-Authenticate': 'Bearer realm="trail-mix"' },
        contentType: 'text/html',
        body: '<!doctype html><title>Forbidden</title>',
      }),
  },
  {
    lapse: 'a redirect to the sign-in',
    sized: 'phone',
    size: SIZES.phone,
    answer: (route: Route) => route.continue({ url: access.url.href }),
  },
];

/** How many times a call is asked before the page asks again only every 8 seconds or more. */
const QUICK_ASKS = 4;

const isSave = (url: string) => new URL(url).pathname === '/api/saveDraft';
const isSend = (url: string) => new URL(url).pathname === '/api/send';
const isMark = (url: string) => new URL(url).pathname === '/api/setFlags';

/** Whether the page says it can't reach Trail Mix anywhere, which a lapse is not. */
const saysCantReach = async (page: Page) => (await page.getByText(/Can’t reach/).count()) > 0;

for (const { lapse, sized, size, answer } of LAPSES) {
  test(`a sign-in lapsed as ${lapse} keeps what's written, and once signed in again it's sent once`, async () => {
    const page = await app.open({ ...size, colorScheme: 'dark' });
    const subject = `Signed in again ${Date.now()}`;
    // Access answers every call, until the member has signed in again.
    const asked = { lapsedSaves: 0, sends: 0, savedAt: 0, marks: 0 };
    let isSignedIn = false;
    await page.route(CALLS, (route) => {
      const url = route.request().url();
      if (isSend(url)) asked.sends++;
      if (isSignedIn) {
        if (isSave(url)) asked.savedAt ||= Date.now();
        if (isMark(url)) asked.marks++;
        return route.fallback();
      }
      if (isSave(url)) asked.lapsedSaves++;
      return answer(route);
    });
    // The page stays this page throughout: nothing written is lost to a reload. Nor does anything
    // say it couldn't, such as the read mark the desktop's open conversation meets the lapse with,
    // since the lapse's own toast says why.
    await page.evaluate(() => {
      Object.assign(window, { isKept: true });
      new MutationObserver(() => {
        if (/Couldn['’]t/.test(document.body.textContent ?? ''))
          Object.assign(window, { saidCouldnt: true });
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });

    await page.keyboard.press('c');
    await page.getByRole('combobox', { name: 'To' }).fill('ari@example.com');
    await page.getByRole('textbox', { name: 'Subject' }).fill(subject);
    await page.getByRole('textbox', { name: 'Message' }).click();
    await page.keyboard.type('Bring the map.');
    // The save meets the lapse, which the composer and one toast say, with the way to sign in.
    await page.getByText('Not saved yet. Sign in to save.').waitFor();
    const lapsed = toast(page, /^Your sign-in to Trail Mix has lapsed\./);
    await lapsed.waitFor();

    // Send takes the message at once, and waits for its save to be answered.
    await page.getByRole('button', { name: 'Send', exact: true }).filter({ visible: true }).click();
    await toast(page, /^Sending to ari@example\.com once you’re signed in again\.$/).waitFor();
    await until(() => asked.lapsedSaves >= QUICK_ASKS, 15_000);
    expect(asked.sends).toBe(0);
    expect(await saysCantReach(page)).toBe(false);
    await page.screenshot({ path: join(RESULTS, `lapse-${ENGINE.name()}-${sized}.png`) });

    // A browser that keeps the window to sign in from opening leaves the page to say how to let it.
    const signIn = page
      .getByRole('button', { name: 'Sign in', exact: true })
      .filter({ visible: true });
    await page.evaluate(() => {
      const opening = window.open.bind(window);
      window.open = () => {
        window.open = opening;
        return null;
      };
    });
    await signIn.click();
    await toast(page, /allow pop-ups for Trail Mix and try again\.$/).waitFor();

    // Sign in opens a window, which lands once Access has signed the member in, tells the page and
    // closes itself. The page asks again at once, long before its next ask was due.
    isSignedIn = true;
    const opened = page.waitForEvent('popup');
    await signIn.click();
    const signingIn = await opened;
    await signingIn.waitForEvent('close');
    const closedAt = Date.now();
    expect(new URL(signingIn.url()).pathname).toBe('/signed-in');
    await until(() => asked.savedAt, 4_000);
    expect(asked.savedAt - closedAt).toBeLessThan(2_000);
    await toast(page, /^Sent to ari@example\.com$/).waitFor({ timeout: 30_000 });
    await lapsed.waitFor({ state: 'detached' });
    expect(await saysCantReach(page)).toBe(false);
    expect(asked.sends).toBe(1);
    expect(await page.evaluate(() => 'isKept' in window)).toBe(true);
    expect(await page.evaluate(() => 'saidCouldnt' in window)).toBe(false);
    // The conversation the desktop opened is still open, so its read mark lands now, once.
    if (sized === 'desktop') expect(asked.marks).toBe(1);

    // It went once, and its draft has gone.
    await page.unroute(CALLS);
    await goTo(page, 'Sent', 'Personal');
    await page.getByRole('option', { name: new RegExp(subject) }).click({ timeout: 30_000 });
    const shown = reader(page);
    await shown.getByRole('heading', { level: 1, name: subject }).waitFor();
    await shown.getByRole('article').first().waitFor();
    await expect(shown.getByRole('article').count()).resolves.toBe(1);
    await goTo(page, 'Drafts');
    await expect(page.getByRole('option', { name: new RegExp(subject) }).count()).resolves.toBe(0);
  }, 90_000);
}
