import { describe, expect, test } from 'bun:test';
import { alarmAt, erasesAt, idlenessOf, isWorthNoting, scheduleOf, type Waking } from './idle.ts';

const opened = Date.UTC(2026, 10, 10);
const DAY = 24 * 60 * 60_000;

test('a member’s Mailroom stays open for 30 days after it was last opened, and rests from the 30th', () => {
  expect(idlenessOf(opened, opened)).toBe('open');
  expect(idlenessOf(opened, opened + 30 * DAY - 1)).toBe('open');
  expect(idlenessOf(opened, opened + 30 * DAY)).toBe('resting');
});

test('a resting Mailroom erases itself from the 90th day, and wakes for that alone', () => {
  expect(idlenessOf(opened, opened + 90 * DAY - 1)).toBe('resting');
  expect(idlenessOf(opened, opened + 90 * DAY)).toBe('erasing');
  expect(idlenessOf(opened, opened + 400 * DAY)).toBe('erasing');
  expect(erasesAt(opened)).toBe(opened + 90 * DAY);
});

test('an opening is written down at most once an hour', () => {
  expect(isWorthNoting(opened, opened)).toBe(false);
  expect(isWorthNoting(opened, opened + 60 * 60_000 - 1)).toBe(false);
  expect(isWorthNoting(opened, opened + 60 * 60_000)).toBe(true);
});

describe('the wake schedule', () => {
  const now = opened + DAY;
  const MINUTE = 60_000;
  /** A member's Mailroom, closed, last checked five minutes ago. */
  const waking = (change: Partial<Waking> = {}): Waking => ({
    now,
    hasAccounts: true,
    isWatched: false,
    isNotifying: false,
    checkedAt: now - 5 * MINUTE,
    openedAt: opened,
    ...change,
  });
  const scheduled = (change: Partial<Waking> = {}) => scheduleOf(waking(change));

  test('while a device is open, the alarm comes every minute, and each account is checked every five', () => {
    expect(scheduled({ isWatched: true })).toEqual({ pollAt: now + MINUTE, isCheckDue: true });
    expect(scheduled({ isWatched: true, checkedAt: now - MINUTE })).toEqual({
      pollAt: now + MINUTE,
      isCheckDue: false,
    });
  });

  test('with no device open, a member’s Mailroom checks every five minutes, or every four while one is notified', () => {
    expect(scheduled()).toEqual({ pollAt: now + 5 * MINUTE, isCheckDue: true });
    expect(scheduled({ checkedAt: now - 4 * MINUTE }).isCheckDue).toBe(false);
    expect(scheduled({ isNotifying: true, checkedAt: now - 4 * MINUTE })).toEqual({
      pollAt: now + 4 * MINUTE,
      isCheckDue: true,
    });
  });

  test('a check is due up to a second early, since an alarm may come by another machine’s clock', () => {
    expect(scheduled({ checkedAt: now - 5 * MINUTE + 1000 }).isCheckDue).toBe(true);
    expect(scheduled({ checkedAt: now - 5 * MINUTE + 1001 }).isCheckDue).toBe(false);
  });

  test('a Mailroom holding no account checks nothing and sleeps until its erase, open or not', () => {
    const erase = { pollAt: opened + 90 * DAY, isCheckDue: false };
    expect(scheduled({ hasAccounts: false })).toEqual(erase);
    expect(scheduled({ hasAccounts: false, isWatched: true, checkedAt: 0 })).toEqual(erase);
  });

  test('a resting Mailroom checks nothing and sleeps until its erase', () => {
    expect(scheduled({ now: opened + 30 * DAY, checkedAt: 0 })).toEqual({
      pollAt: opened + 90 * DAY,
      isCheckDue: false,
    });
  });

  test('the alarm comes as the schedule says, or sooner for a send or a sign-in', () => {
    const pollAt = now + 5 * MINUTE;
    expect(alarmAt({ pollAt, sendAt: undefined, signInAt: undefined })).toBe(pollAt);
    expect(alarmAt({ pollAt, sendAt: now + MINUTE, signInAt: now + 2 * MINUTE })).toBe(
      now + MINUTE,
    );
    expect(alarmAt({ pollAt, sendAt: now + DAY, signInAt: now + 2 * MINUTE })).toBe(
      now + 2 * MINUTE,
    );
  });
});
