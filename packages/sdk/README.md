# @replayground/sdk

Connects a TypeScript or JavaScript app to Replayground, a local debugger. It shows what one click did across your web app, queue, worker, database and email, and lets you run it again.

```sh
npm install --save-dev @replayground/sdk
REPLAYGROUND=1 node --import @replayground/sdk/register server.js
```

It sends data only to `127.0.0.1`, hides secrets first, and does nothing in production or without `REPLAYGROUND=1`. What it collects, the supported libraries and how to add your own are in the README of the repository.

MIT licensed.
