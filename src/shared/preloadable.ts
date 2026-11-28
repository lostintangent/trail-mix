import { lazy, type ComponentType } from 'react';

/**
 * A component that loads apart from the first screen, with a way to load it ahead of need, which
 * says whether it has. Once loaded it comes through a thenable that settles at once, which React
 * renders without suspending, so the first time it shows doesn't wait out the pause React gives a
 * Suspense reveal. One whose code fails to load, as a build a deploy has replaced does, renders
 * nothing, never an error, until the page reloads for the code it missed.
 */
export function preloadable<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  let loaded: ComponentType<Props> | undefined;
  const preload = async () => {
    loaded ??= await load().catch(() => undefined);
    return loaded !== undefined;
  };
  const Component = lazy<ComponentType<Props>>(() => {
    if (!loaded) return preload().then(() => ({ default: loaded ?? Nothing }));
    const ready = { default: loaded };
    const settled = { then: (resolve: (module: typeof ready) => void) => resolve(ready) };
    return settled as unknown as Promise<typeof ready>;
  });
  return { Component, preload };
}

const Nothing = () => null;
