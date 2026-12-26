# Changelog

## 0.1.0, not released yet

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
