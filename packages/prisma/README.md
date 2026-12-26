# @replayground/prisma

Shows Prisma calls in Replayground by model and operation, with the SQL that each one ran inside it.

```sh
npm install --save-dev @replayground/prisma
```

Add it to `replayground.config.ts`:

```ts
import prisma from '@replayground/prisma';
import { defineConfig } from '@replayground/sdk';

export default defineConfig({ addons: [prisma()] });
```

Then wrap your client where you create it:

```ts
import { watchPrisma } from '@replayground/prisma';

export const db = watchPrisma(new PrismaClient({ adapter }));
```

If your production build leaves out development packages, install this one as a normal dependency. Without Replayground attached, `watchPrisma` returns the same client, so nothing changes in production.

- Tested with Prisma 7 and `@prisma/adapter-pg`. Prisma 8 is a different API and is not supported.
- The SQL comes from the driver, so it needs an adapter whose driver the SDK captures.
- `watchPrisma` uses `$extends`, so client methods that Prisma removes from extended clients, such as `$on`, have to be called before it.
- It uses only the public API of the SDK. Copy it to start an add-on for another library.

MIT licensed.
