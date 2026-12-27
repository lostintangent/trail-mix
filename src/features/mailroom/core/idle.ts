/**
 * When a Mailroom wakes on its own, and how long it keeps working for a member who stopped opening
 * it. While a device is open it wakes every minute, and otherwise every few minutes to check mail.
 *
 * It is opened when a signed-in device asks it for something: a query, a command, the hint socket
 * or a message's bytes. Its own alarm, sync and sends don't count, and nor does a notification it
 * sends. Unopened for a while, it rests: it stops checking mail and sleeps, and opening it again
 * picks up from the stored cursors. Unopened for longer, it erases itself.
 */

const DAY_MS = 24 * 60 * 60_000;

/** A Mailroom rests after 30 days unopened, and erases itself after 90. */
const RESTS_AFTER_MS = 30 * DAY_MS;
const ERASES_AFTER_MS = 90 * DAY_MS;

/**
 * How often an opening is written down. Days decide what happens, so an hour is close enough, and
 * a member reading mail doesn't write to storage with every request.
 */
const NOTED_EVERY_MS = 60 * 60_000;

/** Where a Mailroom stands, by how long since it was last opened. */
type Idleness = 'open' | 'resting' | 'erasing';

export function idlenessOf(openedAt: number, now: number): Idleness {
  const unopened = now - openedAt;
  if (unopened >= ERASES_AFTER_MS) return 'erasing';
  if (unopened >= RESTS_AFTER_MS) return 'resting';
  return 'open';
}

/** When a resting Mailroom next needs to wake on its own: to erase itself. */
export const erasesAt = (openedAt: number) => openedAt + ERASES_AFTER_MS;

/** Whether an opening at `now` is worth writing down, given the one written last. */
export const isWorthNoting = (openedAt: number, now: number) => now - openedAt >= NOTED_EVERY_MS;

/** While a device is open, the alarm keeps the Mailroom in memory and its Inbox watches alive. */
const WATCHING_MS = 60_000;

/** Every account is checked this often, whether or not a device is open. */
const CHECKING_MS = 5 * 60_000;

/**
 * How often while any device is notified, so mail that lands just after a check still reaches it
 * within five minutes, with the sync and the push service's share of the time.
 */
export const NOTIFYING_CHECKING_MS = 4 * 60_000;

/**
 * How early an alarm may come by this instance's clock, since a Durable Object may wake on another
 * machine, so a check it is due doesn't slip a whole interval.
 */
const ALARM_SLACK_MS = 1_000;

/** What a wake of a Mailroom that isn't erasing goes by. */
export type Waking = {
  now: number;
  /** Whether it holds any account to check. */
  hasAccounts: boolean;
  /** Whether any device has its hint socket open. */
  isWatched: boolean;
  /** Whether any device is notified of new Inbox mail. */
  isNotifying: boolean;
  /** When every account was last checked, or 0 before the first check. */
  checkedAt: number;
  openedAt: number;
};

/**
 * When the Mailroom next wakes by its own clock, and whether this wake checks every account. One
 * that holds no account or rests checks nothing, and sleeps until it erases itself.
 */
export function scheduleOf({
  now,
  hasAccounts,
  isWatched,
  isNotifying,
  checkedAt,
  openedAt,
}: Waking): { pollAt: number; isCheckDue: boolean } {
  if (!hasAccounts || idlenessOf(openedAt, now) !== 'open') {
    return { pollAt: erasesAt(openedAt), isCheckDue: false };
  }
  const checkingMs = isNotifying ? NOTIFYING_CHECKING_MS : CHECKING_MS;
  return {
    pollAt: now + (isWatched ? WATCHING_MS : checkingMs),
    isCheckDue: now - checkedAt >= checkingMs - ALARM_SLACK_MS,
  };
}

/**
 * When the alarm next comes: as the schedule wakes the Mailroom, or sooner for a send or a sign-in.
 */
export const alarmAt = (at: {
  pollAt: number;
  sendAt: number | undefined;
  signInAt: number | undefined;
}) => Math.min(at.pollAt, at.sendAt ?? at.pollAt, at.signInAt ?? at.pollAt);
