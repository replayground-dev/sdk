// What `@replayground/test` needs from the SDK. Not meant for apps.
import type { HeldResponse } from '@replayground/protocol';
import { begin, fail, flushNow, isRecording, prepareHold, succeed, within } from './notes.js';

export { isRecording, flushNow };
export { quoteTable } from './rows.js';
export { ignoreServer } from './libraries/http.js';
export { prove } from './access.js';
export { definedAt } from './config.js';

export interface HeldJob {
  readonly id: string;
  readonly name: string;
  readonly queue: string;
  readonly data: unknown;
}

/** Runs a job's handler as a captured step that cannot reach a queue, an inbox or a service. */
export async function runHeld(
  job: HeldJob,
  responses: readonly HeldResponse[],
  work: () => unknown,
): Promise<unknown> {
  prepareHold();
  const note = begin(
    'job',
    job,
    ({ data, id, name, queue }) => [
      name,
      JSON.stringify(data),
      { id, prefix: 'saved-test', queue },
      1,
      1,
      undefined,
    ],
    true,
  );
  note.hold = { responses: [...responses] };
  try {
    const result = await within(note, async () => work());
    succeed(note);
    return result;
  } catch (error) {
    fail(note, error);
    throw error;
  } finally {
    flushNow();
  }
}
