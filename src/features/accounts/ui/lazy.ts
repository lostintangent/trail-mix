import { preloadable } from '../../../shared/preloadable.ts';

/**
 * The account screens load apart from the first screen, which has mail to show: the first-run
 * screen when there's none, an account's page, and the questions before a removal or an erase. The first-run
 * screen shows once it has loaded, so it never waits behind an empty Suspense.
 */
export const { Component: FirstRun, preload: preloadFirstRun } = preloadable(
  async () => (await import('./FirstRun.tsx')).FirstRun,
);

export const { Component: AccountPage } = preloadable(
  async () => (await import('./AccountPage.tsx')).AccountPage,
);

export const { Component: RemoveQuestion } = preloadable(
  async () => (await import('./RemoveQuestion.tsx')).RemoveQuestion,
);

export const { Component: EraseQuestion } = preloadable(
  async () => (await import('./EraseQuestion.tsx')).EraseQuestion,
);
