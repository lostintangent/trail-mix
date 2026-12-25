import { useSyncExternalStore } from 'react';
import { listeners } from '../../../shared/listeners.ts';
import { isLapsed } from '../../../shared/reasons.ts';
import type { Unanswered } from './rpc.ts';

/**
 * Whether the member's sign-in to Trail Mix has lapsed: a call to the Mailroom met Cloudflare
 * Access in the Worker's place, and no call has been answered since. Only an answer ends it, so a
 * window that signed in to some other cookie jar leaves it standing. Sign in opens a window of its
 * own, so nothing on the page is lost to a reload. Once Access has signed the member in there, the
 * window says so to every Trail Mix on the device, which is only a nudge: what waits for an answer
 * asks again at once, and so it does when the lapse ends.
 */
let lapse: { isWindowBlocked: boolean } | undefined;
const changes = listeners();
const nudges = listeners();
let signedIn: BroadcastChannel | undefined;

/** Notes what a call to the Mailroom came to: an answer, or the error it failed with. */
export function noteAnswer(failure?: unknown) {
  const { status, isRefused } = (failure ?? {}) as Unanswered;
  if (isLapsed(failure)) begin();
  else if (failure === undefined || isRefused || status !== undefined) end();
}

/** Whether the sign-in has lapsed, and whether the window to sign in again was blocked since. */
export const useLapse = () => useSyncExternalStore(changes.subscribe, () => lapse);

/** Hears when what waits for an answer should ask again now. */
export const onNudge = nudges.subscribe;

/**
 * Opens the window that signs in again, which must come from the member's own tap or key, or the
 * browser blocks it. The window keeps its opener, without which `open` can't say it opened.
 */
export function signInAgain() {
  const isOpened = open(SIGNED_IN_PATH, 'trail-mix-sign-in', 'popup,width=480,height=640') !== null;
  if (!lapse || lapse.isWindowBlocked === !isOpened) return;
  lapse = { isWindowBlocked: !isOpened };
  changes.tell();
}

/** Tells every Trail Mix open on this device that Access has just signed the member in again. */
export function saySignedIn() {
  const channel = new BroadcastChannel(SIGNED_IN);
  channel.postMessage(true);
  channel.close();
}

/** Where the window that signs in again lands, once Access has signed the member in. */
const SIGNED_IN_PATH = '/signed-in';
const SIGNED_IN = 'trail-mix.signed-in';

function begin() {
  if (lapse) return;
  lapse = { isWindowBlocked: false };
  signedIn = new BroadcastChannel(SIGNED_IN);
  signedIn.onmessage = () => nudges.tell();
  changes.tell();
}

function end() {
  if (!lapse) return;
  lapse = undefined;
  signedIn?.close();
  signedIn = undefined;
  changes.tell();
  nudges.tell();
}
