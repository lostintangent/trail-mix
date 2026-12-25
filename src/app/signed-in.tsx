import { colorVars, spacingVars, typeScaleVars } from '@astryxdesign/core/theme/tokens.stylex';
import * as stylex from '@stylexjs/stylex';
import { createFileRoute } from '@tanstack/react-router';
import { useEffect } from 'react';
import { saySignedIn } from '../features/mailroom/client/index.ts';
import { tm } from './theme/tokens.stylex.ts';

export const Route = createFileRoute('/signed-in')({ component: SignedIn });

/**
 * Where the window that signs in again lands, once Access has signed the member in on its way. It
 * tells every Trail Mix open on the device, which asks its Mailroom again, then closes. It asks the
 * Mailroom nothing itself, so it opens no socket and keeps no snapshot, and says it's done where
 * the browser won't let it close.
 */
function SignedIn() {
  useEffect(() => {
    saySignedIn();
    close();
  }, []);
  return (
    <main {...stylex.props(styles.desk)}>
      <p role="status" {...stylex.props(styles.said)}>
        Signed in. You can close this window.
      </p>
    </main>
  );
}

const styles = stylex.create({
  desk: {
    minHeight: '100dvh',
    display: 'grid',
    placeItems: 'center',
    padding: spacingVars['--spacing-6'],
    backgroundColor: colorVars['--color-background-body'],
  },
  said: {
    margin: 0,
    color: tm.textQuiet,
    fontSize: typeScaleVars['--text-supporting-size'],
  },
});
