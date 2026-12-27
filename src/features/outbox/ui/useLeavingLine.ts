import { useState } from 'react';
import { useCommands } from '../../commands/index.ts';
import { useLapse } from '../../mailroom/client/index.ts';
import type { Leaving } from '../core/leaving.ts';
import { formatAhead } from '../core/later.ts';
import { byStanding, isUndoable, type ByStanding, type Standing } from '../core/standing.ts';
import { useSendStanding } from './useSendStanding.ts';

/** What a send's line in its conversation says, and the one thing it offers to do. */
type LeavingLine = {
  standing: Standing;
  /** Where it stands, in the place its copy's time will take. */
  said: string;
  /** Why it hasn't gone, or why Undo didn't take it back, beneath. */
  reason?: string;
  action?: { label: 'Undo' | 'Open Outbox'; run: () => void; isBusy: boolean };
  /** What assistive tech hears as it changes. Its countdown's seconds aren't announced. */
  told: string;
};

/**
 * A send followed to the end of its conversation, as its line there tells it while the member is
 * on that conversation: its countdown with Undo, the time it goes, that it's sending or went, or
 * why it didn't with the way to the Outbox.
 */
export function useLeavingLine(leaving: Leaving): LeavingLine {
  const { standing, undoing, undo } = useSendStanding(leaving.id, leaving);
  const goToOutbox = useCommands().find((command) => command.id === 'go.outbox');
  const refused = typeof undoing === 'object' ? undoing.refused : undefined;
  const { said, reason: why } = byStanding(saidFor(useLapse() !== undefined), standing);
  const reason = [refused, why].filter(Boolean).join(' ') || undefined;
  const action: LeavingLine['action'] = isUndoable(standing)
    ? { label: 'Undo', run: undo, isBusy: undoing === 'asking' }
    : goToOutbox && (standing.is === 'failed' || standing.is === 'retrying')
      ? { label: 'Open Outbox', run: () => void goToOutbox.run(), isBusy: false }
      : undefined;
  const told = useTold(standing, said, reason);
  return { standing, said, ...(reason && { reason }), ...(action && { action }), told };
}

/** What a line says for where its send stands, and why it hasn't gone, if it hasn't. */
const saidFor = (isLapsed: boolean): ByStanding<{ said: string; reason?: string }> => ({
  counting: ({ seconds }) => ({ said: `Sending in ${seconds}s` }),
  scheduled: ({ at }) => ({ said: formatAhead(at) }),
  sending: () => ({ said: 'Sending…' }),
  sent: () => ({ said: 'Sent' }),
  retrying: ({ error }) => ({ said: 'Not sent yet', reason: `${error} Trying again.` }),
  failed: ({ error }) => ({ said: 'Couldn’t send', reason: error }),
  undone: () => ({ said: 'Undone' }),
  unreached: ({ error }) => ({
    said: 'Not sent yet',
    reason: isLapsed
      ? 'It sends once you’re signed in again.'
      : `Can’t reach Trail Mix. ${error} Trying again.`,
  }),
});

/**
 * What a line announces, once for each change in where its send stands or why: a countdown as it
 * begins, rather than each second of it.
 */
function useTold(standing: Standing, said: string, reason: string | undefined): string {
  const key = `${standing.is}\u0000${reason ?? ''}`;
  const text =
    standing.is === 'counting'
      ? `Sending in ${standing.seconds} seconds.`
      : [`${said}.`, reason].filter(Boolean).join(' ');
  const [told, setTold] = useState({ key, text });
  if (told.key !== key) setTold({ key, text });
  return told.text;
}
