import {
  clickNotification,
  showPush,
  type Clicked,
  type Pushed,
} from '../features/notifications/index.ts';
import { answerFor, isShellOf } from '../features/offline/index.ts';

/**
 * The service worker, built to `/sw.js` by `src/shared/build/serviceWorker.ts`, which hands it its
 * build: a version and every file the build serves. It keeps those files and the build's shell,
 * so an installed Trail Mix opens with no network, and leaves every other request to the network.
 * It shows the notifications pushed to the device, and acts on a tap or a button.
 *
 * A new worker takes over at once. It keeps the previous build's files, so a page still running
 * that build can load what it hasn't yet, and drops anything older.
 */

declare const BUILD: { version: string; kept: string[] };

type Extendable = Event & { waitUntil(promise: Promise<unknown>): void };
type Fetching = Extendable & {
  request: Request;
  preloadResponse: Promise<Response | undefined>;
  respondWith(response: Promise<Response>): void;
};
type Worker = {
  addEventListener(type: 'install' | 'activate', listener: (event: Extendable) => void): void;
  addEventListener(type: 'fetch', listener: (event: Fetching) => void): void;
  addEventListener(type: 'push', listener: (event: Pushed) => void): void;
  addEventListener(type: 'notificationclick', listener: (event: Clicked) => void): void;
  skipWaiting(): Promise<void>;
  clients: {
    claim(): Promise<void>;
    matchAll(options: {
      type: 'window';
      includeUncontrolled: boolean;
    }): Promise<{ focus(): Promise<unknown>; postMessage(message: unknown): void }[]>;
    openWindow(url: string): Promise<unknown>;
  };
  registration: {
    navigationPreload?: { enable(): Promise<void> };
    showNotification(title: string, options: object): Promise<void>;
  };
  location: Location;
};

const worker = self as unknown as Worker;
// Read once, since the build inlines it wherever it is named.
const { version, kept: files } = BUILD;
const PREFIX = 'trail-mix-';
const CACHE = `${PREFIX}${version}`;
const KEPT = new Set(files);
/** Where the build's shell is kept. Every address loads the same shell. */
const SHELL = '/';

worker.addEventListener('install', (event) => {
  event.waitUntil(keepBuild().then(() => worker.skipWaiting()));
});

worker.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const builds = (await caches.keys()).filter((key) => key.startsWith(PREFIX) && key !== CACHE);
      // Caches list in the order they were made, so the last is the build before this one.
      await Promise.all(builds.slice(0, -1).map((key) => caches.delete(key)));
      await worker.registration.navigationPreload?.enable();
      await worker.clients.claim();
    })(),
  );
});

worker.addEventListener('push', (event) => showPush(worker, event));
worker.addEventListener('notificationclick', (event) => clickNotification(worker, event));

worker.addEventListener('fetch', (event) => {
  const answer = answerFor(event.request, worker.location.origin, KEPT);
  if (answer === 'kept') event.respondWith(keptFile(event.request));
  else if (answer === 'shell') event.respondWith(loadPage(event));
});

/**
 * A built file as this build keeps it, or else as the build before kept it, for a page still
 * running that build, or else the network's. A kept file is the build's whatever the request sent,
 * such as an Origin the host varies by.
 */
async function keptFile(request: Request): Promise<Response> {
  const options = { ignoreVary: true };
  return (
    (await (await caches.open(CACHE)).match(request, options)) ??
    (await caches.match(request, options)) ??
    fetch(request)
  );
}

/**
 * A page from the network, whose shell is kept when it is this build's. Only when the network
 * can't be reached does the kept shell answer. A redirect, such as Access asking for a sign-in,
 * goes to the page as it came and is never kept.
 */
async function loadPage(event: Fetching): Promise<Response> {
  try {
    const response = (await event.preloadResponse) ?? (await fetch(event.request));
    event.waitUntil(keepShell(response.clone()));
    return response;
  } catch {
    return (await (await caches.open(CACHE)).match(SHELL)) ?? Response.error();
  }
}

async function keepShell(response: Response) {
  if (!response.ok || response.type !== 'basic' || response.redirected) return;
  const html = await response.text();
  if (!isShellOf(html, KEPT)) return;
  const cache = await caches.open(CACHE);
  await cache.put(SHELL, new Response(html, { headers: response.headers }));
}

/** Every file of the build, and its shell if the network gives it, before this worker takes over. */
async function keepBuild() {
  const cache = await caches.open(CACHE);
  await Promise.all(
    files.map(async (path) => {
      const response = await fetch(new Request(path, { cache: 'reload' }));
      if (!response.ok) throw new Error(`Couldn't keep ${path}: ${response.status}`);
      await cache.put(path, response);
    }),
  );
  const shell = await fetch(new Request(SHELL, { cache: 'reload', redirect: 'manual' })).catch(
    () => undefined,
  );
  if (shell) await keepShell(shell);
}
