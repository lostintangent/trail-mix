/** Where the reader draws a conversation's actions: a desktop's bar, or a phone's top and island. */
export type ActionsSlot = 'bar' | 'top' | 'island';

/** The triage controls drawn together: filing, which archives, deletes and moves, marking, or both. */
export type TriagePart = 'all' | 'filing' | 'marking';

/**
 * Which triage controls a slot shows, if it shows any. A desktop's bar shows them all, and a
 * phone, which has no bar, splits them: marking at the top of the screen and filing in the island,
 * beside its main action. A desktop draws no top bar and no island.
 */
export function triageAt(slot: ActionsSlot, isPhone: boolean): TriagePart | undefined {
  if (isPhone === (slot === 'bar')) return undefined;
  return slot === 'bar' ? 'all' : slot === 'top' ? 'marking' : 'filing';
}
