import { preloadable } from '../../../shared/preloadable.ts';

/** The palette's list and the shortcut sheet load when first shown, off the first load. */
export const { Component: CommandMatches, preload: preloadCommandMatches } = preloadable(
  async () => (await import('./CommandMatches.tsx')).CommandMatches,
);

export const { Component: ShortcutSheet } = preloadable(
  async () => (await import('./ShortcutSheet.tsx')).ShortcutSheet,
);
