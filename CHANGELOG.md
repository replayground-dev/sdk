# Changelog

## 0.1.1, 2 January 2027

- Records errors that nothing caught, next to the request or job they came from. An app that stops now sends its last steps first. Before, a crash lost the run that caused it.
- A request whose visitor left before the answer no longer shows status 200, and can be replayed.
- Shows the names of columns in SQL such as `a.session_id = b.session_id`, and values inside a query in brackets, when they are not secret.
- Shows the real error and its line when a framework, such as Next.js, answers 500 and only prints the error. Errors from promises that nobody waits for are recorded as well, under the request that caused them.
- Follows jobs of BullMQ flows and repeated jobs from the request that added them.
- Records cursors of `postgres`, `pg` query objects, and raw commands of `redis`, and reads emails that are sent as written text, also in parts or encoded.
- Undo works in databases with a column named `t`, which turned it off for every table. It also puts back rows that swapped a unique value, rows that point at each other, tables with a trigger such as one for `updated_at`, and columns that the database numbers itself.
- Undo tries every way to put rows back with `postgres` as well as with `pg`. It stops, and says so, when a trigger would write more rows or a newer row would change.
- Offers no replay for a body that did not arrive in full.
- Undo also covers tables that inherit from the one written, and puts back lists, records and `hstore` values exactly.
- Replays a request whose visitor closed the connection right after the answer. Such a replay went to port 80 before.
- An app says that it is there as soon as its server listens. A request can be replayed right after a restart, without opening a page first.
- Tells of a request as soon as it starts, so one that hangs the app, or whose app the system kills, is still shown and can be replayed.
- Shows the object that an app printed before it answered 500, when there is no error to show.
- Loses the last steps of a crash less often on a busy computer.
- Says `Binary data` for a body that is not text, and shows addresses in the letters of their language.

## 0.1.0, 1 January 2027

First version.

- Captures HTTP requests and calls, `postgres`, `pg`, `mysql2`, `ioredis`, `redis`, BullMQ, Nodemailer and terminal output, with no change to the app's code.
- Runs jobs and requests again, also with outside calls answered from the recording.
- Holds back emails, new jobs and calls to other services during such a run.
- Runs a job from another computer, with its name and data.
- `step` for your own steps, and `defineAddon` for other libraries.
- `@replayground/prisma` shows Prisma calls.
- `@replayground/test` runs saved jobs as tests, with Vitest or `node:test`. It can start an app first, such as one of NestJS, and check texts in an email.
- A replay is refused when the queue already ran the job again by itself.
- Says which queries read rows that a saved test will not have, and when a worker that has just started cannot read any yet.
- Names runs after Next.js server actions, webhooks and, with one import, the button that was clicked.
