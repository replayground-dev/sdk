import { current, isRecording, log } from '../notes.js';

/** Reads what the app already formatted for the terminal, so `console.log` does no extra work. */
export function watchLogs(): void {
  for (const name of ['stdout', 'stderr'] as const) {
    const stream = process[name];
    const { write } = stream;
    stream.write = function replaygroundWrite(
      this: typeof stream,
      chunk: unknown,
      ...rest: unknown[]
    ) {
      if (isRecording() && typeof chunk === 'string') {
        const note = current();
        if (note !== undefined) log(note, name, chunk);
      }
      return (write as (...args: unknown[]) => boolean).call(this, chunk, ...rest);
    } as typeof stream.write;
  }
}
