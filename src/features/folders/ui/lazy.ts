import { preloadable } from '../../../shared/preloadable.ts';

/**
 * What changes folders loads apart from the first screen: the menus, the name field when one is
 * named, and the question before a delete.
 */
export const { Component: FolderMenu } = preloadable(
  async () => (await import('./FolderMenu.tsx')).FolderMenu,
);

export const { Component: ActionsMenu, preload: preloadActionsMenu } = preloadable(
  async () => (await import('./ActionsMenu.tsx')).ActionsMenu,
);

export const { Component: NameField } = preloadable(
  async () => (await import('./NameField.tsx')).NameField,
);

export const { Component: DeleteQuestion } = preloadable(
  async () => (await import('./DeleteQuestion.tsx')).DeleteQuestion,
);
