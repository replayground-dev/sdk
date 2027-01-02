import type { JobRef } from '@replayground/protocol';
import { addQueueKeys } from './redis.js';
import {
  begin,
  current,
  fail,
  handleReplays,
  hold,
  isHolding,
  isIdle,
  isRecording,
  jobRef,
  json,
  succeed,
  takeHold,
  tell,
  within,
  type JobCommand,
  type Note,
} from '../notes.js';
import { stopTracking, takeTracker, track } from '../undo.js';
import { reportChanges } from '../changes.js';

interface Owner {
  readonly name: string;
  readonly opts?: { readonly prefix?: string };
}
interface Job {
  readonly id?: string;
  readonly name: string;
  readonly data: unknown;
  readonly attemptsMade: number;
  readonly opts: { attempts?: number; readonly delay?: number };
  readonly delay?: number;
  readonly finishedOn?: number;
  getState(): Promise<string>;
  retry(state: 'completed' | 'failed'): Promise<void>;
  promote(): Promise<void>;
  updateData(data: unknown): Promise<void>;
}
interface JobClass {
  readonly prototype: { validateOptions?(job: unknown): void };
  create(queue: Owner, name: string, data: unknown, options?: unknown): Promise<Job>;
  createBulk(
    queue: Owner,
    jobs: readonly { readonly name: string; readonly data: unknown }[],
  ): Promise<Job[]>;
  fromId(owner: Owner, id: string): Promise<Job | undefined>;
}
interface Worker extends Owner {
  readonly Job: JobClass;
  /** Only there when the job's code is a file that BullMQ runs in another process or thread. */
  readonly childPool?: unknown;
  callProcessJob(job: Job, ...rest: unknown[]): Promise<unknown>;
  waitUntilReady(...args: unknown[]): Promise<unknown>;
  run(...args: unknown[]): Promise<unknown>;
}

interface Queued {
  readonly owner: Owner;
  readonly name: string;
  readonly data: string;
}
const packQueued = ({ owner, name, data }: Queued, id: string | undefined): unknown[] => [
  name,
  data,
  id === undefined ? undefined : jobRef(owner, id),
];

interface Attempt {
  readonly job: Job;
  readonly ref: JobRef;
  readonly name: string;
  readonly data: string;
  readonly attempt: number;
  readonly attempts: number;
}
/** Notes are packed a moment later, when BullMQ has decided whether it tries again. */
const packAttempt = ({ attempt, attempts, data, job, name, ref }: Attempt): unknown[] => [
  name,
  data,
  ref,
  attempt,
  attempts,
  job.attemptsMade >= attempt && attempt < attempts && job.finishedOn === undefined
    ? (job.delay ?? 0)
    : undefined,
];

const enqueue = (owner: Owner, name: string, data: unknown): Note<Queued, string> =>
  begin('enqueue', { data: json(data), name, owner }, packQueued);

/** What the app gets during a held replay, instead of a job in the real queue. */
function keepOut(note: Note<Queued, string>, name: string, data: unknown): Job {
  note.held = true;
  const id = `held-${note.id}`;
  succeed(note, id);
  return { attemptsMade: 0, data, id, name, opts: {} } as unknown as Job;
}

/**
 * Both methods are awaited inside BullMQ, so listening to their promises cannot hide an
 * unhandled rejection from the app.
 */
export function watchJobs(library: JobClass): void {
  const { create, createBulk } = library;
  library.create = function replaygroundCreate(queue, name, data, options) {
    if (isIdle()) return create.call(this, queue, name, data, options);
    const note = enqueue(queue, name, data);
    if (note.hold !== undefined) return Promise.resolve(keepOut(note, name, data));
    const created = create.call(this, queue, name, data, options);
    created.then(
      (job) => succeed(note, job.id),
      (error: unknown) => fail(note, error),
    );
    return created;
  };
  library.createBulk = function replaygroundCreateBulk(queue, jobs) {
    if (isIdle()) return createBulk.call(this, queue, jobs);
    const notes = jobs.map(({ name, data }) => enqueue(queue, name, data));
    if (notes[0]?.hold !== undefined)
      return Promise.resolve(
        notes.map((note, index) => keepOut(note, jobs[index]?.name ?? '', jobs[index]?.data)),
      );
    const created = createBulk.call(this, queue, jobs);
    created.then(
      (done) => notes.forEach((note, index) => succeed(note, done[index]?.id)),
      (error: unknown) => notes.forEach((note) => fail(note, error)),
    );
    return created;
  };
}

interface FlowNode {
  readonly name: string;
  readonly queueName: string;
  readonly prefix?: string;
  readonly data?: unknown;
  readonly children?: readonly FlowNode[];
}
interface HeldNode {
  readonly job: Job;
  readonly children?: readonly HeldNode[];
}
interface FlowProducer {
  readonly opts?: { readonly prefix?: string };
  add(flow: FlowNode, options?: unknown): Promise<unknown>;
  addBulk(flows: readonly FlowNode[]): Promise<unknown>;
}

/** Flows put whole trees of jobs in the queue without `Job.create`. */
export function watchFlows(library: { readonly prototype: FlowProducer }): void {
  const { add, addBulk } = library.prototype;
  const enqueueNode = (producer: FlowProducer, node: FlowNode): Note<Queued, string> => {
    const prefix = node.prefix ?? producer.opts?.prefix;
    const owner = { name: node.queueName, ...(prefix === undefined ? {} : { opts: { prefix } }) };
    return enqueue(owner, node.name, node.data);
  };
  const keepNode = (producer: FlowProducer, node: FlowNode): HeldNode => {
    const job = keepOut(enqueueNode(producer, node), node.name, node.data);
    return node.children === undefined
      ? { job }
      : { children: node.children.map((child) => keepNode(producer, child)), job };
  };
  const listNodes = (nodes: readonly FlowNode[]): readonly FlowNode[] =>
    nodes.flatMap((node) => [node, ...listNodes(node.children ?? [])]);
  /** The answer has the shape of the flow, so both lists are in the same order. */
  const listJobs = (nodes: readonly HeldNode[]): readonly Job[] =>
    nodes.flatMap(({ children, job }) => [job, ...listJobs(children ?? [])]);
  const follow = <T>(
    producer: FlowProducer,
    flows: readonly FlowNode[],
    start: () => Promise<T>,
    read: (answer: T) => readonly HeldNode[],
  ): Promise<T> => {
    let notes: readonly Note<Queued, string>[] = [];
    try {
      notes = listNodes(flows).map((node) => enqueueNode(producer, node));
    } catch {
      // BullMQ itself says what is wrong with a flow that cannot be read.
    }
    const added = start();
    // The app gets this promise, so an error that it does not handle stays unhandled.
    return added.then(
      (answer) => {
        // BullMQ answers nothing while it closes.
        const jobs = answer === undefined ? [] : listJobs(read(answer));
        notes.forEach((note, index) => succeed(note, jobs[index]?.id));
        return answer;
      },
      (error: unknown) => {
        notes.forEach((note) => fail(note, error));
        throw error;
      },
    );
  };
  library.prototype.add = function replaygroundFlow(flow, options) {
    if (isIdle()) return add.call(this, flow, options);
    if (current()?.hold !== undefined) return Promise.resolve(keepNode(this, flow));
    return follow(
      this,
      [flow],
      () => add.call(this, flow, options),
      (answer) => [answer as HeldNode],
    );
  };
  library.prototype.addBulk = function replaygroundFlows(flows) {
    if (isIdle()) return addBulk.call(this, flows);
    if (current()?.hold !== undefined)
      return Promise.resolve(flows.map((flow) => keepNode(this, flow)));
    return follow(
      this,
      flows,
      () => addBulk.call(this, flows),
      (answer) => answer as readonly HeldNode[],
    );
  };
}

/**
 * Repeated jobs are stored by classes of their own, which get the job's name and data. The older
 * ones end in `Job.create`, which is noted already, so those are only kept out of a held replay.
 */
export function watchSchedule(
  prototype: object,
  method: string,
  nameAt: number,
  isNotedLater = false,
): void {
  const owner = prototype as Record<string, (this: Owner, ...args: unknown[]) => unknown>;
  const original = owner[method];
  if (original === undefined) return;
  owner[method] = function replaygroundSchedule(...args) {
    // A worker plans the next round by itself after each one.
    const isNextRound =
      (args.at(-1) as { readonly producerId?: unknown } | undefined)?.producerId !== undefined;
    if (isIdle() || isNextRound || (isNotedLater && current()?.hold === undefined))
      return original.apply(this, args);
    const name = String(args[nameAt]);
    const data = args[nameAt + 1];
    const note = enqueue(this, name, data);
    if (note.hold !== undefined) return Promise.resolve(keepOut(note, name, data));
    const planned = original.apply(this, args) as Promise<Job | undefined>;
    return planned.then(
      (job) => {
        succeed(note, job?.id);
        return job;
      },
      (error: unknown) => {
        fail(note, error);
        throw error;
      },
    );
  };
}

const workers = new Map<string, Worker>();
const keyOf = (ref: Pick<JobRef, 'prefix' | 'queue'>): string => `${ref.prefix}:${ref.queue}`;

/** Jobs that this process added for a run from another computer. */
const imported = new Set<string>();

/** Adds a job that was never in this Redis, under the id that the run knows it by. */
async function addImported(
  worker: Worker,
  ref: JobRef,
  { name, data }: { readonly name: string; readonly data: string },
): Promise<void> {
  // BullMQ refuses whole numbers as chosen ids, but the other computer may have counted to this
  // one. A clash with a job that is already here is checked before this runs.
  class Imported extends (worker.Job as unknown as new () => object) {
    validateOptions(): void {}
  }
  await (Imported as unknown as JobClass).create(worker, name, JSON.parse(data), {
    attempts: 1,
    jobId: ref.id,
  });
  imported.add(`${keyOf(ref)}:${ref.id}`);
}

const RAN_ITSELF =
  'The queue already ran this job again by itself, so this replay did nothing. Look at the newer attempt first.';

async function replay(command: JobCommand): Promise<void> {
  const { attempt, commandId, create, data, hold: responses, job: ref } = command;
  const key = `${keyOf(ref)}:${ref.id}`;
  try {
    const worker = workers.get(keyOf(ref));
    if (worker === undefined)
      throw new Error(`No worker for the queue "${ref.queue}" is running here.`);
    if (responses !== undefined && worker.childPool !== undefined)
      throw new Error(
        'The code of this job runs in a process of its own, where nothing can be held back. Nothing was run. To run it for real, replay it with sending turned on.',
      );
    const job = await worker.Job.fromId(worker, ref.id);
    if (command.track === true) await track(key);
    if (create !== undefined) {
      if (job === undefined) {
        if (responses !== undefined) hold(`${keyOf(ref)}:${ref.id}`, responses);
        await addImported(worker, ref, data === undefined ? create : { ...create, data });
        tell({ result: { commandId, ok: true }, type: 'replayed' });
        return;
      }
      // Counted ids repeat between computers. Someone else's job must not be run by mistake.
      const isSame =
        imported.has(`${keyOf(ref)}:${ref.id}`) ||
        (job.name === create.name && json(job.data) === json(JSON.parse(create.data)));
      if (!isSame)
        throw new Error(`The queue "${ref.queue}" already has a different job with id ${ref.id}.`);
    }
    if (job === undefined) throw new Error('That job is no longer in Redis.');
    const state = await job.getState();
    if (state === 'active' || state === 'waiting' || state === 'prioritized') {
      throw new Error('That job is already waiting or running.');
    }
    // Read after the state. An attempt that ends later than this can no longer be repeated,
    // because BullMQ only moves a job that is still in that state.
    const latest = await worker.Job.fromId(worker, ref.id);
    if ((latest?.attemptsMade ?? 0) > (attempt ?? job.attemptsMade)) throw new Error(RAN_ITSELF);
    if (responses !== undefined) hold(`${keyOf(ref)}:${ref.id}`, responses);
    if (data !== undefined) await job.updateData(JSON.parse(data));
    // The same job runs again, so an automatic retry cannot also run it a second time.
    if (state === 'failed' || state === 'completed') await job.retry(state);
    else if (state === 'delayed')
      await job.promote().catch((cause: unknown) => {
        throw new Error(RAN_ITSELF, { cause });
      });
    else throw new Error(`A job that is "${state}" cannot be replayed.`);
    tell({ result: { commandId, ok: true }, type: 'replayed' });
  } catch (error) {
    takeHold(key);
    stopTracking(key);
    const message = error instanceof Error ? error.message : String(error);
    tell({ result: { commandId, message, ok: false }, type: 'replayed' });
  }
}

export function watchWorker(library: { readonly prototype: Worker }): void {
  const { callProcessJob, run, waitUntilReady } = library.prototype;
  // BullMQ asks whether it is ready before every job.
  const keys = new WeakMap<Worker, string>();
  const meet = (worker: Worker): void => {
    let key = keys.get(worker);
    if (key === undefined) keys.set(worker, (key = keyOf(jobRef(worker, ''))));
    if (!workers.has(key)) tell({ name: key, type: 'queue' });
    workers.set(key, worker);
  };
  handleReplays((command) => void replay(command));

  // BullMQ calls this itself, inside `new Worker`, unless the app asked to start it later.
  // An app that starts inside a saved test must not take the real jobs of the queue.
  const isSavedTest = process.env['REPLAYGROUND_SAVED_TEST'] === '1';
  library.prototype.run = function replaygroundRun(...args) {
    if (isSavedTest) return Promise.resolve();
    meet(this);
    return run.apply(this, args);
  };
  library.prototype.waitUntilReady = function replaygroundReady(...args) {
    meet(this);
    return waitUntilReady.apply(this, args);
  };

  library.prototype.callProcessJob = function replaygroundProcess(job, ...rest) {
    if (!isRecording() && !isHolding()) return callProcessJob.call(this, job, ...rest);
    const ref = jobRef(this, job.id);
    const key = `${keyOf(ref)}:${ref.id}`;
    const held = takeHold(key);
    if (!isRecording() && held === undefined) return callProcessJob.call(this, job, ...rest);
    // The queue would run a failed job again by itself, and send everything for real.
    if (held !== undefined) job.opts.attempts = job.attemptsMade + 1;
    const attempt: Attempt = {
      attempt: job.attemptsMade + 1,
      attempts: job.opts.attempts ?? 1,
      data: json(job.data),
      job,
      name: job.name,
      ref,
    };
    const note = begin('job', attempt, packAttempt, true);
    note.hold = held;
    const tracker = takeTracker(key);
    note.tracker = tracker;
    try {
      const running = within(note, () => callProcessJob.call(this, job, ...rest));
      // The processor may return a plain value.
      if (typeof running?.then === 'function')
        running.then(
          () => {
            succeed(note);
            if (tracker !== undefined) reportChanges(note as Note, tracker);
          },
          (error: unknown) => {
            fail(note, error);
            if (tracker !== undefined) reportChanges(note as Note, tracker);
          },
        );
      else succeed(note);
      return running;
    } catch (error) {
      fail(note, error);
      throw error;
    }
  };
}

/** Every queue asks this class for its keys, which tells its Redis commands from the app's. */
export function watchKeys(library: {
  readonly prototype: { readonly prefix: string; getKeys(name: string): unknown };
}): void {
  const { getKeys } = library.prototype;
  library.prototype.getKeys = function replaygroundKeys(name) {
    addQueueKeys(this.prefix, name);
    return getKeys.call(this, name);
  };
}
