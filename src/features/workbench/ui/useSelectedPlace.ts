import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  addressOf,
  type BundleId,
  type ConversationId,
  type Place,
  type View,
} from '../../mail/core/index.ts';
import { conversationQuery } from '../../mailroom/client/index.ts';
import { useLatest } from '../../../shared/useLatest.ts';

/**
 * The open conversation and the place, kept together. A change of view pushes the place, so Back
 * returns to it, except while a search is typed, which replaces it at each key. The selection
 * replaces it, so moving by key adds no history. A place the workbench didn't move to arrives from
 * outside, as a load, a link, Back and Forward bring one, and the workbench follows it, until the
 * member moves on. A place whose conversation has gone opens its view with nothing selected, or its
 * bundle with no thread.
 *
 * A phone pushes what it opens, so Back returns to what it was opened over. The workbench keeps the
 * address of each entry it pushed, from the one it first pushed over to the one shown, and its own
 * Back is the browser's only where the entry beneath shows what that Back promises, so it never
 * leaves Trail Mix from a place a link or a reload opened. A replace that would show what the entry
 * beneath shows goes back to that entry instead, so no two entries in a row show the same place.
 */
export function useSelectedPlace({
  place,
  onPlaceChange,
  onBack,
  bundle,
  open,
  isMany,
  arrive,
  close,
}: {
  place: Place;
  onPlaceChange: (place: Place, history: 'push' | 'replace') => void;
  /** The browser's Back. */
  onBack: () => void;
  /** The bundle selected, if one is. */
  bundle: BundleId | undefined;
  /** The one conversation open, selected or a thread of the bundle selected, if one is. */
  open: ConversationId | undefined;
  /** Whether several are, which the address leaves out. */
  isMany: boolean;
  /** Follows a place that arrived from outside. */
  arrive: (place: Place) => void;
  /** Closes the conversation open, as one gone from the server leaves nothing open. */
  close: () => void;
}) {
  const { view } = place;
  // The place this workbench last moved to, so one it didn't is known to have arrived.
  const moved = useRef(place);
  // What the selection last wrote, so it doesn't write back a place it already holds.
  const written = useRef(place.open ?? place.bundle);
  // The address of each entry this workbench pushed to open something, after the one it first
  // pushed over, the last the entry shown. Only its own Back keeps it, since a move through the
  // browser's history may leave any of it.
  const pushed = useRef<string[]>([]);
  const isGoingBack = useRef(false);
  // The place that came from outside, until the member moves on. The conversation it opens is
  // looked up, since it may have gone since the address was written.
  const [arrived, setArrived] = useState<Place | undefined>(place);
  const latest = useLatest({ place, bundle, open, arrive, close });
  // The browser's Back, to the entry beneath the one shown, which this workbench pushed over.
  const goBack = useCallback(() => {
    pushed.current.pop();
    isGoingBack.current = true;
    onBack();
  }, [onBack]);
  // Moves the place, pushing an entry or replacing the one shown. An entry pushed to open something
  // goes on the stack, and one pushed for a view starts it over, since Back from it returns to
  // another view.
  const move = useCallback(
    (next: Place, history: 'push' | 'replace' | 'open') => {
      const stack = pushed.current;
      const address = addressOf(next);
      if (history === 'replace' && stack.at(-2) === address) return goBack();
      moved.current = next;
      if (history === 'open' && stack.length === 0) stack.push(addressOf(latest.current.place));
      if (history === 'open') stack.push(address);
      else if (history === 'push') stack.length = 0;
      else if (stack.length > 0) stack[stack.length - 1] = address;
      onPlaceChange(next, history === 'replace' ? 'replace' : 'push');
    },
    [onPlaceChange, goBack, latest],
  );

  useEffect(() => {
    if (place === moved.current) return;
    moved.current = place;
    if (isGoingBack.current) isGoingBack.current = false;
    else pushed.current = [];
    written.current = place.open ?? place.bundle;
    setArrived(place);
    latest.current.arrive(place);
  }, [place, latest]);

  // Only a change of selection moves the place, not the place moving under a selection that hasn't
  // followed it yet.
  const at = open ?? bundle;
  useEffect(() => {
    if (isMany || at === written.current) return;
    written.current = at;
    setArrived(undefined);
    const { place, bundle, open } = latest.current;
    move(placeIn(place.view, bundle, open), 'replace');
  }, [isMany, at, move, latest]);

  const opens = arrived?.open;
  const { data: shown } = useQuery({
    ...conversationQuery(opens ?? ''),
    enabled: opens !== undefined,
  });
  useEffect(() => {
    if (opens === undefined || shown === undefined || shown.length > 0) return;
    setArrived(undefined);
    // The member may have moved on already, as archiving it does.
    const { place, bundle, open } = latest.current;
    if (open !== opens) return;
    written.current = bundle;
    latest.current.close();
    move(placeIn(place.view, bundle, undefined), 'replace');
  }, [opens, shown, move, latest]);

  // The view changes under the open conversation, as a search typed or a folder renamed changes it.
  // A filter turned on or off takes the place of the view it filters.
  const onViewChange = useCallback(
    (next: View, history?: 'push' | 'replace') => {
      const { place, bundle, open } = latest.current;
      move(placeIn(next, bundle, open), history ?? historyFrom(place.view));
    },
    [move, latest],
  );
  // The member chooses a view, which opens with nothing open, until its newest fills it.
  const chooseView = useCallback(
    (next: View) => {
      written.current = undefined;
      setArrived(undefined);
      move({ view: next }, historyFrom(latest.current.place.view));
    },
    [move, latest],
  );
  // The member shows a bundle, a thread in it or a conversation, or nothing, in the view: opened
  // over the entry shown, so Back returns to it, or in its place.
  const show = useCallback(
    (opened: Omit<Place, 'view'>, history: 'open' | 'replace') => {
      written.current = opened.open ?? opened.bundle;
      const { view } = latest.current.place;
      move(placeIn(view, opened.bundle, opened.open), history);
    },
    [move, latest],
  );
  // Back to `to` in the view, where the entry beneath the one shown, which this workbench pushed
  // over, shows it, and otherwise nothing, for the member to close what's open in its place.
  const back = useCallback(
    (to: Omit<Place, 'view'>) => {
      const { view } = latest.current.place;
      if (pushed.current.at(-2) !== addressOf(placeIn(view, to.bundle, to.open))) return false;
      goBack();
      return true;
    },
    [goBack, latest],
  );
  // A search typed or a filter turned on makes a view of its own, which the place didn't name.
  const isArrived = arrived?.view === view;
  return { show, back, onViewChange, chooseView, isArrived };
}

/** The place of a view, with the bundle and the conversation open in it, if any. */
const placeIn = (
  view: View,
  bundle: BundleId | undefined,
  open: ConversationId | undefined,
): Place => ({
  view,
  ...(bundle === undefined ? {} : { bundle }),
  ...(open === undefined ? {} : { open }),
});

/** A step to a new view is pushed, so Back returns, except from a search, which it takes the place of. */
const historyFrom = (view: View) => (view.in === 'search' ? 'replace' : 'push');
