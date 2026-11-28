import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useLatest } from '../../../shared/useLatest.ts';
import { UNDO_SECONDS } from '../core/outbox.ts';
import {
  isUndoable,
  standingOfFollowed,
  standingOfPress,
  standingOfWait,
  type Followed,
  type Standing,
} from '../core/standing.ts';
import { unreachedOf, useAsked } from './asked.ts';
import { useTicking, useWakeAt } from './clock.ts';
import { undo as undoSend } from './undo.ts';
import { offerUndo } from './undoable.ts';

/** How Undo pressed on a send has gone: not pressed, asking, done, or refused for a reason. */
type Undoing = 'idle' | 'asking' | 'done' | { refused: string };

/**
 * Where a send stands now, and Undo for it, as its line in its conversation and its toast both tell
 * it. Its countdown turns over each second on time, and a wait for a later time ends when its
 * countdown begins. The rest come with the Outbox's snapshots, what this device has `seen` of the
 * send there, and until the Outbox shows it, from this device's asking the Mailroom for it. Undo
 * stops a press the Mailroom doesn't have yet, or takes the send back once it does, and while it
 * can, Undo's key reaches a send this device asked for.
 */
export function useSendStanding(
  id: string,
  {
    seen,
    closes,
    isInSent = false,
  }: {
    seen?: Followed | undefined;
    /** When its undo window closes on this device's clock. */
    closes: number;
    /** Whether its conversation holds its copy, which says it went though it left unbegun. */
    isInSent?: boolean;
  },
): { standing: Standing; undoing: Undoing; undo: () => void } {
  const queryClient = useQueryClient();
  const [now, setNow] = useState(Date.now);
  const [undoing, setUndoing] = useState<Undoing>('idle');
  const asked = useAsked(id);
  // Undone once Undo has brought its message back, wherever it was pressed, the Outbox included.
  const standing: Standing =
    undoing === 'done' || asked?.hand.is === 'stopped'
      ? { is: 'undone' }
      : seen
        ? standingOfFollowed(seen, closes, now, isInSent)
        : standingOfPress(
            standingOfWait(new Date(closes).toISOString(), closes, now),
            unreachedOf(asked?.hand),
          );
  useWakeAt(standing.is === 'scheduled' ? closes - UNDO_SECONDS * 1000 : undefined, setNow);
  useTicking(
    standing.is === 'counting' || (standing.is === 'unreached' && standing.isWaiting),
    setNow,
  );

  const undo = async () => {
    if (undoing !== 'idle') return;
    setUndoing('asking');
    const refused = await undoSend(queryClient, id, seen?.last);
    setUndoing(refused === undefined ? 'done' : { refused });
  };
  const latestUndo = useLatest(undo);
  const canUndo = isUndoable(standing) && undoing === 'idle' && asked !== undefined;
  useEffect(() => {
    if (!canUndo) return;
    return offerUndo({ id, takeBack: () => void latestUndo.current() });
  }, [canUndo, id, latestUndo]);

  return { standing, undoing, undo: () => void undo() };
}
