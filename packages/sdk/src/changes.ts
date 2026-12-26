import { tell, type Note } from './notes.js';
import { finishTracking, type Tracker } from './undo.js';

/** Tells the window which rows a replay changed, once the replay is over. */
export function reportChanges(note: Note, tracker: Tracker): void {
  void finishTracking(tracker).then(
    (changes) => {
      if (changes !== undefined) tell({ changes, step: note.id, type: 'changes' });
    },
    // The replay itself worked. It only cannot be undone.
    () => undefined,
  );
}
