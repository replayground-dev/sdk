# Contributing

## Run it

You need Node 22.15 or newer, pnpm and Docker.

```sh
docker run -d --name rgsdk-pg -p 127.0.0.1:55433:5432 \
  -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test -e POSTGRES_DB=test postgres:17-alpine
docker run -d --name rgsdk-redis -p 127.0.0.1:56380:6379 redis:7-alpine
docker run -d --name rgsdk-mysql -p 127.0.0.1:53306:3306 \
  -e MYSQL_ROOT_PASSWORD=test -e MYSQL_USER=test -e MYSQL_PASSWORD=test -e MYSQL_DATABASE=test mysql:8.4
pnpm install
pnpm check
```

The tests never touch your own `~/.replayground`. They create and empty their own tables. To use other addresses, set `TEST_DATABASE_URL`, `TEST_REDIS_URL` and `TEST_MYSQL_URL`.

| Command              | What it does                                                     |
| -------------------- | ---------------------------------------------------------------- |
| `pnpm check`         | Lint, format check, build and all tests                          |
| `pnpm bench`         | Times the SDK's own work for each step. Fails above the limits   |
| `pnpm bench:app`     | Compares whole requests. Needs a quiet computer to say anything  |
| `pnpm test:versions` | Capture tests with the oldest and newest version of each library |

## The rule that comes first

An app must not be able to tell that the SDK is there. A change that breaks one of these is not merged:

- The same results, errors, unhandled rejections and order of work, with and without the SDK.
- At most 15 µs of work on the app's thread for each recorded step, and 1 µs while paused.
- If the SDK fails, it turns itself off and the app goes on.

In practice:

- A hook keeps references and times. Reading, masking and formatting happen in `background.ts`, on another thread.
- Do not call `.then` on a promise that the app gets. It hides an unhandled rejection. Listen inside the library's own callbacks instead, as `libraries/pg.ts` and `libraries/redis.ts` do. It is safe only when the library itself waits for that promise, and then a comment says so.
- Do not add an `error` listener to something the app gets. Use `errorMonitor`.
- Start every hook with `isRecording()`, and leave when it is false.

## Add a library

Many libraries need no change here: write an [add-on](README.md#show-a-library-that-is-not-in-the-list) and publish it yourself. Choose built-in support when the library is common and the hook needs no app code.

1. Find the one method that every call goes through, and the file it is in.
2. Write `packages/sdk/src/libraries/<name>.ts` with a `watch` function. Call `begin` before the work and `succeed` or `fail` after it. `pack` turns what you kept into plain values.
3. Add its file to the list in `register.ts`. If Next.js would bundle the library, add it to `EXTERNAL` in `loader.ts`.
4. If no existing kind of note fits, describe it in `read.ts`. Mask every value there.
5. Add routes to a fixture app in `packages/sdk/test/fixtures`: results, errors, order and unhandled rejections. The tests call each route with and without the SDK and compare.
6. Add a case to `bench/own-work.ts` and its versions to `scripts/versions.ts`.

## Style

TypeScript strict, no `any`, and comments only for reasons. Write for someone who does not know the code.
