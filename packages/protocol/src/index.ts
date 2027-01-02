/** Raised whenever a message changes in a way an older server or SDK cannot read. */
export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 4700;
export const DEFAULT_SMTP_PORT = 4725;
/** Marks a request that Replayground sent again. Never present on normal traffic. */
export const REPLAY_HEADER = 'x-replayground-replay';
export const CLICK_COOKIE = 'replayground_click';

export const LAYERS = ['web', 'database', 'queue', 'worker', 'email', 'outside'] as const;
export type Layer = (typeof LAYERS)[number];

export type StepKind = 'request' | 'query' | 'enqueue' | 'job' | 'email' | 'fetch' | 'custom';
export type StepStatus = 'running' | 'ok' | 'failed';

export interface CapturedError {
  readonly name: string;
  readonly message: string;
  readonly stack: string;
  readonly code?: string;
}

/** Identifies a job across processes. Nothing is added to the job's own data. */
export interface JobRef {
  readonly prefix: string;
  readonly queue: string;
  readonly id: string;
}

export interface EmailContent {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

export interface LogLine {
  readonly at: number;
  readonly stream: 'stdout' | 'stderr';
  readonly text: string;
}

/** Ready-made parts. An add-on describes its details with these and never runs code in the window. */
export type Detail =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'field'; readonly label: string; readonly value: string }
  | { readonly type: 'code'; readonly code: string; readonly language?: string }
  | {
      readonly type: 'table';
      readonly columns: readonly string[];
      readonly rows: readonly (readonly string[])[];
    };

/** Sent when a step starts and again when it ends. A short step is sent once, already finished. */
export interface StepEvent {
  readonly id: string;
  /** One request or one job attempt. The server decides which run it belongs to. */
  readonly contextId: string;
  readonly parentId?: string;
  readonly kind: StepKind;
  readonly layer: Layer;
  readonly title: string;
  readonly status: StepStatus;
  /** Milliseconds since 1970, with fractions. */
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly error?: CapturedError;
  readonly logs?: readonly LogLine[];
  readonly job?: JobRef;
  /** The job's name exactly as the app wrote it. */
  readonly jobName?: string;
  readonly attempt?: number;
  readonly maxAttempts?: number;
  /** When the queue will try again by itself. */
  readonly retryAt?: number;
  /** The text of the control the person clicked, when known. */
  readonly click?: string;
  readonly method?: string;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly statusCode?: number;
  readonly sql?: string;
  readonly params?: readonly string[];
  readonly rows?: number;
  readonly table?: string;
  readonly write?: boolean;
  /** A job's data or a request's body, as formatted text with secrets masked. */
  readonly payload?: string;
  readonly response?: string;
  readonly email?: EmailContent;
  /** The original request, encrypted for this computer only. Used to replay it, never shown. */
  readonly sealed?: string;
  /** The replay command that caused this step. */
  readonly replayId?: string;
  /** Answered from the recording. Nothing left the app. */
  readonly held?: boolean;
  /** An error that nothing in the app caught. Usually it stopped the app. */
  readonly uncaught?: true;
  readonly addon?: string;
  readonly icon?: string;
  readonly details?: readonly Detail[];
}

/** An error the app caught, seen only while "Find caught errors" is on. */
export interface HiddenError {
  readonly contextId: string;
  readonly stepId: string;
  readonly at: number;
  readonly error: CapturedError;
}

export interface ProcessInfo {
  readonly version: number;
  readonly sdk: string;
  readonly id: string;
  readonly name: string;
  readonly root: string;
  readonly pid: number;
  readonly node: string;
  /** When the process started. Code saved later is not in it, unless its tools reload code. */
  readonly startedAt: number;
  readonly libraries: readonly string[];
  readonly queues: readonly string[];
  readonly addons: readonly { readonly name: string; readonly replay: boolean }[];
}

/** A query that a job ran, asked again to learn which rows it reads. */
export interface ReadQuery {
  readonly sql: string;
  readonly params: readonly string[];
}
export type SavedRow = Readonly<Record<string, unknown>>;
/** Table name to its rows. A table that others point at comes before them. */
export type SavedRows = Readonly<Record<string, readonly SavedRow[]>>;

/** One row that a replay changed. The key is masked like everything else. */
export interface RowChange {
  readonly table: string;
  readonly change: 'added' | 'updated' | 'removed';
  readonly key: string;
}

/** SDK to server, one JSON message per line. */
export type AgentMessage =
  | { readonly type: 'hello'; readonly process: ProcessInfo }
  | {
      readonly type: 'steps';
      readonly steps: readonly StepEvent[];
      /** Steps thrown away because the app was too busy. */
      readonly dropped: number;
    }
  | { readonly type: 'hidden'; readonly errors: readonly HiddenError[] }
  | { readonly type: 'replayed'; readonly result: ReplayResult }
  | {
      readonly type: 'changes';
      /** The replayed request or job. */
      readonly stepId: string;
      /** The first of them. `total` counts all. */
      readonly rows: readonly RowChange[];
      readonly total: number;
      /** Tables that the replay may have changed, and that cannot be put back. */
      readonly missed: readonly string[];
      /** The rows as they were, encrypted for this computer only. */
      readonly sealed?: string;
    }
  | {
      readonly type: 'rows';
      readonly requestId: string;
      readonly rows: SavedRows;
      /**
       * The SQL of queries that read tables, but whose rows are not all in `rows`. The text is
       * the same as in the request. Left out when nothing is missing.
       */
      readonly unread?: readonly string[];
      /**
       * Nobody was asked, because the app has not used a Postgres connection yet. Empty `rows`
       * without this mean that the queries found nothing.
       */
      readonly notReady?: true;
    };

/** Server to SDK, one JSON message per line. */
export type ServerMessage =
  | {
      readonly type: 'settings';
      readonly recording: boolean;
      readonly hiddenErrors: boolean;
      readonly disabledAddons: readonly string[];
      /** Extra field names to hide, set by the developer or their team. */
      readonly mask: readonly string[];
    }
  | { readonly type: 'replay'; readonly command: ReplayCommand }
  /** Puts back the rows of one `changes` message. Answered with `replayed`. */
  | { readonly type: 'undo'; readonly commandId: string; readonly sealed: string }
  | { readonly type: 'rows'; readonly requestId: string; readonly reads: readonly ReadQuery[] };

/** A recorded answer from an outside service, given again instead of calling it. */
export interface HeldResponse {
  readonly method: string;
  readonly url: string;
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

interface Command {
  readonly commandId: string;
  /** Present when outside calls and emails must not leave the app. */
  readonly hold?: readonly HeldResponse[];
  /** Asks for a `changes` message when the replay is over. */
  readonly track?: true;
}
export type ReplayCommand =
  | (Command & {
      readonly kind: 'job';
      readonly job: JobRef;
      /**
       * The number of the last attempt that the person could see. When the queue has tried again
       * since then, the replay is refused, because the job would run a second time.
       */
      readonly attempt?: number;
      /** Replaces the job's data for an edited replay. JSON text. */
      readonly data?: string;
      /**
       * Adds the job instead of looking it up. For a run that came from another computer, whose
       * job was never in this Redis. `data` is JSON text. The new job gets the id in `job`.
       */
      readonly create?: { readonly name: string; readonly data: string };
    })
  | (Command & { readonly kind: 'request'; readonly sealed: string; readonly body?: string })
  | (Command & { readonly kind: 'addon'; readonly addon: string; readonly sealed: string });

export interface ReplayResult {
  readonly commandId: string;
  readonly ok: boolean;
  readonly message?: string;
  /** This process cannot reach the right database. Another one may. */
  readonly isElsewhere?: true;
}
