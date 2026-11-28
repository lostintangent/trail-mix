import { listeners } from './listeners.ts';

/**
 * The page reloads on its own for one reason: code it asked for is missing, as a build's is once a
 * deploy has replaced it, which Vite reports for every import of the app's code that fails. The
 * reload waits for the network and for whatever holds it off, as text not yet saved or a press of
 * Send on its way does, and comes at most once a minute, so code a deploy lacks can't keep a page
 * reloading.
 */

const RELOAD_AT_MOST_EVERY_MS = 60_000;
/** When this tab last reloaded for missing code. */
const RELOADED_AT = 'trail-mix.reloaded-for-code';

const holds = new Set<object>();
const released = listeners();
let isWaiting = false;

/** A hold on reloading, which work a reload would lose sets while it would. */
export function reloadHold(): (isHeld: boolean) => void {
  const hold = {};
  return (isHeld) => {
    if (isHeld) holds.add(hold);
    else if (holds.delete(hold) && holds.size === 0) released.tell();
  };
}

/** Reloads the page whenever code it asks for is missing, once it may. */
export function reloadForMissingCode() {
  window.addEventListener('vite:preloadError', () => void reload());
}

async function reload() {
  if (isWaiting) return;
  isWaiting = true;
  while (holds.size > 0 || !navigator.onLine) {
    await (holds.size > 0 ? untilReleased() : untilOnline());
  }
  isWaiting = false;
  if (mayReload()) location.reload();
}

const untilReleased = () =>
  new Promise<void>((resolve) => {
    const stop = released.subscribe(() => {
      stop();
      resolve();
    });
  });

const untilOnline = () =>
  new Promise<void>((resolve) =>
    window.addEventListener('online', () => resolve(), { once: true }),
  );

function mayReload(): boolean {
  try {
    if (Date.now() - Number(sessionStorage.getItem(RELOADED_AT)) < RELOAD_AT_MOST_EVERY_MS) {
      return false;
    }
    sessionStorage.setItem(RELOADED_AT, String(Date.now()));
    return true;
  } catch {
    // With nowhere to note it, a reload could follow a reload with no end.
    return false;
  }
}
