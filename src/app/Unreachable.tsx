import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Icon } from '@astryxdesign/core/Icon';
import { colorVars, spacingVars, typeScaleVars } from '@astryxdesign/core/theme/tokens.stylex';
import * as stylex from '@stylexjs/stylex';
import { useQuery } from '@tanstack/react-query';
import { CloudOff, Hourglass, LogIn } from 'lucide-react';
import { accountsQuery, whatFailed, type Unanswered } from '../features/mailroom/client/index.ts';
import { isLapsed } from '../shared/reasons.ts';
import { tm } from './theme/tokens.stylex.ts';

/**
 * The Mailroom couldn't be asked, as when the network is down or the sign-in has lapsed, and what
 * failed. It asks again by itself when the page is seen again or the network comes back, as after
 * a deploy that cut it off for a moment. Try again loads the page anew, and so does Sign in where
 * the sign-in has lapsed, since nothing is written on this page to lose. The public demo, when it
 * lets no more visitors in, says so instead.
 */
export function Unreachable({ failed }: { failed?: unknown }) {
  useQuery({
    ...accountsQuery,
    // Its tries were just spent, so it waits to be seen again with a network, or for the network.
    retryOnMount: false,
    refetchOnWindowFocus: () => navigator.onLine,
    refetchOnReconnect: true,
  });
  const said = isLapsed(failed)
    ? LAPSED
    : (failed as Unanswered | undefined)?.status === 429
      ? FULL
      : UNREACHED;
  const { icon, title, description, label } = said;
  return (
    <main {...stylex.props(styles.desk)}>
      <EmptyState
        headingLevel={1}
        icon={<Icon icon={icon} size="lg" color="secondary" />}
        title={title}
        description={description}
        actions={
          <div {...stylex.props(styles.actions)}>
            <Button label={label} variant="primary" onClick={() => location.reload()} />
            {failed !== undefined && said === UNREACHED && (
              <p {...stylex.props(styles.failed)}>{whatFailed(failed)}</p>
            )}
          </div>
        }
      />
    </main>
  );
}

const UNREACHED = {
  icon: CloudOff,
  title: 'Trail Mix can’t reach your mail',
  description: 'It tries again by itself once the connection is back.',
  label: 'Try again',
};
const LAPSED = {
  icon: LogIn,
  title: 'Your sign-in to Trail Mix has lapsed',
  description: 'Sign in again to see your mail.',
  label: 'Sign in',
};
const FULL = {
  icon: Hourglass,
  title: 'Trail Mix’s demo is full for now',
  description:
    'It lets in only so many new visitors at a time. Try again in a while, or deploy a Trail Mix of your own.',
  label: 'Try again',
};

const styles = stylex.create({
  desk: {
    minHeight: '100dvh',
    display: 'grid',
    placeItems: 'center',
    padding: spacingVars['--spacing-6'],
    backgroundColor: colorVars['--color-background-body'],
  },
  actions: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: spacingVars['--spacing-3'],
  },
  failed: {
    margin: 0,
    maxWidth: '36rem',
    color: tm.textQuiet,
    fontSize: typeScaleVars['--text-supporting-size'],
    textAlign: 'center',
    overflowWrap: 'anywhere',
  },
});
