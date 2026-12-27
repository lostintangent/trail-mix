import { useEffect } from 'react';
import type { Command } from '../features/commands/index.ts';
import { signInAgain, useLapse } from '../features/mailroom/client/index.ts';

/**
 * The toast, which the first screen goes without. It loads once that screen is idle, so it's in
 * hand when the sign-in lapses, since a lapsed sign-in lets no more of the app's code load.
 */
export const loadLapseToast = () => import('./LapseToast.tsx');

/**
 * Signing in to Trail Mix again, offered while the sign-in has lapsed. It opens the window that
 * signs in, so it runs from the key or the tap that chose it.
 */
export const signInCommands = (isLapsed: boolean): Command[] =>
  isLapsed
    ? [
        {
          id: 'trailMix.signIn',
          title: 'Sign in to Trail Mix again',
          group: 'This device',
          menuIcon: 'logIn',
          run: signInAgain,
        },
      ]
    : [];

/**
 * Says the sign-in has lapsed for as long as it has, in one toast that offers to sign in again and
 * stays until a call to the Mailroom is answered.
 */
export function useLapseToast() {
  const isLapsed = useLapse() !== undefined;
  useEffect(() => {
    if (!isLapsed) return;
    const shown = loadLapseToast().then(
      ({ showLapseToast }) => showLapseToast(),
      () => undefined,
    );
    return () => void shown.then((dismiss) => dismiss?.());
  }, [isLapsed]);
}
