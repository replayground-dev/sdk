<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/replayground-dev/.github/main/profile/banner-dark.png">
  <img alt="Replayground. See everything your app does after a click." src="https://raw.githubusercontent.com/replayground-dev/.github/main/profile/banner-light.png">
</picture>

# Replayground SDK

[Replayground](https://github.com/replayground-dev) is a local debugger for TypeScript apps. It shows what one click did across your web app, queue, worker, database and email, and lets you run it again. This repository is the open part: the code that runs inside your app.

> [!IMPORTANT]
> The packages are not on npm yet. Until this notice is gone, do not install anything called `@replayground/…` from there, because it is not ours.

```sh
npm install --save-dev @replayground/sdk
REPLAYGROUND=1 node --import @replayground/sdk/register server.js
```

Or, for tools that start Node themselves, such as Next.js:

```sh
REPLAYGROUND=1 NODE_OPTIONS="--import @replayground/sdk/register" next dev
```

Start the web app and the worker this way, and open Replayground. Its own command sets both for you. Your code does not change.

The SDK starts only when `REPLAYGROUND` is `1` and `NODE_ENV` is not `production`, whatever its case. It looks at `NODE_ENV` again before every connection and before it sends anything, because some apps set it after they start. Then it turns itself off until the app starts again.

## What it collects

| Part                                           | What you see                                                                |
| ---------------------------------------------- | --------------------------------------------------------------------------- |
| Requests to your app                           | Method, address, headers, body, status, time                                |
| Calls to other services (`fetch`, `node:http`) | Method, address, answer                                                     |
| Postgres and MySQL queries                     | SQL, values, number of rows, errors                                         |
| Redis commands                                 | Command, values, answer, errors. The commands of BullMQ itself are left out |
| BullMQ jobs                                    | Name, data, attempts, errors, the request that queued them                  |
| Emails (Nodemailer)                            | From, to, subject, content                                                  |
| Terminal output                                | What a request or job wrote                                                 |

It records only what happens inside a request or a job. Bodies are cut at 256 KB.

## What leaves your app

- Everything goes to `127.0.0.1`, to the Replayground window on your own computer. The SDK contacts nothing else, and has no analytics.
- Before it sends anything, the other side has to prove that it can read a key file in your home folder. Programs of other people on the same computer cannot.
- Passwords, tokens, keys, cookies and card numbers are replaced with `[masked]` before they are sent. Add your own field names with `mask`.
- To replay a request, its real headers and body are needed. They are encrypted with a key that stays in your home folder.
  [SECURITY.md](SECURITY.md) says what this protects and what it does not.

## Running something again

You choose what a replay may touch. With "hold outside calls" on:

|                                                                  |                                                            |
| ---------------------------------------------------------------- | ---------------------------------------------------------- |
| `fetch`, `node:http`, `node:https`                               | Get the recorded answer. Without one, the call fails       |
| The `undici` package, and code that kept its own copy of `fetch` | The call fails with a clear message, and nothing is sent   |
| Emails and new BullMQ jobs, also flows and repeated jobs         | Not sent and not queued. Your code gets an ordinary answer |
| Postgres, MySQL and Redis                                        | **Not held.** Your code reads and writes them as usual     |
| Sockets that a library opens itself                              | **Not held**                                               |

## What it costs your app

The app's thread only notes what happened and when. Another thread, with the lowest priority on Linux, does the rest. The limit is 15 µs for each step, and 1 µs while recording is paused. `pnpm bench` measures it and fails above that. The tests run the same app with and without the SDK and compare its results, errors, unhandled rejections and order of work.

One thing does pause your app: "Find caught errors" stops it for a moment at every error. It is off until you turn it on.

## Supported versions

The capture tests passed with these versions, on Node 24:

| Library                             | Oldest | Newest |
| ----------------------------------- | ------ | ------ |
| `postgres`                          | 3.0.0  | 4.3.0  |
| `pg`                                | 8.0.3  | 8.23.1 |
| `mysql2`                            | 3.6.0  | 3.27.0 |
| `ioredis`                           | 5.0.0  | 6.2.0  |
| `redis`                             | 5.0.0  | 6.4.0  |
| `bullmq`                            | 5.4.0  | 6.9.1  |
| `nodemailer`                        | 6.0.0  | 11.1.0 |
| Prisma, with `@replayground/prisma` | 7.0.0  | 7.10.1 |

`bullmq` 5.0 and 5.1 failed: BullMQ picks up a job that is replayed there only after a wait. `mysql2` 3.0 failed: the test app hangs there without the SDK too. `ioredis` in cluster mode has a hook but no test.

Versions between the two should work, but were not run. An unknown version leaves your app as it is, only without capture. `pnpm test:versions` repeats this. Node 24.12 or newer is needed.

It works with plain Node, `tsx` and Next.js with Turbopack. Next.js with webpack has not been tested.

## Settings

Optional, in `replayground.config.ts` in the folder where your app starts:

```ts
import { defineConfig } from '@replayground/sdk';

export default defineConfig({
  name: 'Shop',
  mask: ['nationalId'],
});
```

| Variable            | Use                                                                  |
| ------------------- | -------------------------------------------------------------------- |
| `REPLAYGROUND`      | Has to be `1`, or the SDK does nothing                               |
| `REPLAYGROUND_PORT` | The port of the window. 4700 by default                              |
| `REPLAYGROUND_NAME` | The app's name in the window                                         |
| `REPLAYGROUND_ROOT` | The folder with `replayground.config`, when the app starts elsewhere |
| `REPLAYGROUND_HOME` | Where the keys are kept. `~/.replayground` by default                |

## Better names

Runs are named after the Next.js server action or the webhook (Stripe, GitHub, Polar) that started them. To name them after the button that was clicked, add one line to code that runs in the browser. In Next.js that is `instrumentation-client.ts`:

```ts
import '@replayground/sdk/browser';
```

It puts the button's text in a cookie for 3 seconds, and does nothing in production builds. The SDK does not add this by itself. That would mean changing your HTML on its way out, which changes its length, caching headers, compression and streaming, and a strict content security policy would block it.

## Show your own steps

```ts
import { step } from '@replayground/sdk';

const receipt = await step('Charge card', { amount: 5900 }, () => payments.charge(order));
```

Without Replayground attached, `step` only calls your function.

## Show a library that is not in the list

An add-on wraps the library and describes each call with ready-made parts:

```ts
import { code, defineAddon, field, type Reporter } from '@replayground/sdk';

interface Search {
  readonly index: string;
  readonly text: string;
}

export const searchAddon = defineAddon<Search, { total: number }>({
  name: 'Search',
  layer: 'database',
  icon: 'search',
  capture: (report: Reporter<Search, { total: number }>) => {
    const { query } = SearchClient.prototype;
    SearchClient.prototype.query = function (index, text) {
      return report.step(`Searched ${index}`, { index, text }, () => query.call(this, index, text));
    };
  },
  details: ({ text }, result) => [code(text), field('Results', result?.total ?? 0)],
});
```

Add it to `addons` in your config. [`packages/prisma`](packages/prisma) is a complete one. To add a library to the SDK itself, see [CONTRIBUTING.md](CONTRIBUTING.md#add-a-library).

## Packages

| Package                                       | Use                                    |
| --------------------------------------------- | -------------------------------------- |
| [`@replayground/sdk`](packages/sdk)           | Connects an app, custom steps, add-ons |
| [`@replayground/prisma`](packages/prisma)     | Shows Prisma calls                     |
| [`@replayground/test`](packages/test)         | Runs a saved job as a test             |
| [`@replayground/protocol`](packages/protocol) | Types of the messages                  |

MIT licensed. See [LICENSE](LICENSE).
