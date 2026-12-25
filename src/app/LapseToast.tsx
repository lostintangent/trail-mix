import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { fontWeightVars, spacingVars, typeScaleVars } from '@astryxdesign/core/theme/tokens.stylex';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import * as stylex from '@stylexjs/stylex';
import { LogIn } from 'lucide-react';
import { signInAgain, useLapse } from '../features/mailroom/client/index.ts';
import { toast } from '../shared/toasts.tsx';
import { media } from './theme/tokens.stylex.ts';

const LAPSED = 'Your sign-in to Trail Mix has lapsed.';
const BLOCKED = 'If no window opened to sign in, allow pop-ups for Trail Mix and try again.';

/** Shows the toast that says the sign-in has lapsed, which stays until it's dismissed. */
export const showLapseToast = () => toast({ body: LAPSED, render: () => <LapseToast /> });

/**
 * The card that says the sign-in has lapsed, with Sign in, which opens a window to sign in again
 * so nothing on the page is lost. It has no close, since it goes once the lapse has, and says how
 * to let the window open where the browser seems to have kept it from opening.
 */
function LapseToast() {
  const isWindowBlocked = useLapse()?.isWindowBlocked === true;
  return (
    <div {...stylex.props(styles.row)}>
      <div {...stylex.props(styles.said)}>
        <Icon icon={LogIn} size="sm" color="inherit" />
        <span {...stylex.props(styles.text)}>
          {LAPSED}
          {isWindowBlocked && ` ${BLOCKED}`}
        </span>
      </div>
      <VisuallyHidden role="status">{isWindowBlocked ? BLOCKED : ''}</VisuallyHidden>
      <Button
        label="Sign in"
        variant="ghost"
        size="sm"
        onClick={signInAgain}
        xstyle={styles.action}
      />
    </div>
  );
}

const styles = stylex.create({
  // As a send's toast lays out what it says, so the two read alike when they stand together.
  row: {
    display: 'flex',
    flexWrap: { default: 'nowrap', [media.phone]: 'wrap' },
    alignItems: 'center',
    columnGap: spacingVars['--spacing-2'],
    rowGap: spacingVars['--spacing-1'],
    margin: `calc(-1 * ${spacingVars['--spacing-4']})`,
    paddingBlock: spacingVars['--spacing-2'],
    paddingInlineStart: spacingVars['--spacing-4'],
    paddingInlineEnd: spacingVars['--spacing-2'],
  },
  said: {
    display: 'flex',
    alignItems: 'center',
    gap: spacingVars['--spacing-2'],
    flexGrow: 1,
    minWidth: 0,
  },
  text: {
    minWidth: 0,
    fontSize: typeScaleVars['--text-body-size'],
  },
  action: {
    flexShrink: 0,
    marginInlineStart: 'auto',
    fontWeight: fontWeightVars['--font-weight-semibold'],
  },
});
