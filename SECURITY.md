# Security

Report a problem in private, through "Report a vulnerability" on the Security tab of the repository. Please do not open a public issue for it.

## What the SDK protects

- **Production.** The SDK starts only when `REPLAYGROUND` is `1`, and turns itself off when `NODE_ENV` is `production`. It checks that again before every connection and before it sends anything.
- **Where data goes.** Only to `127.0.0.1`, on `REPLAYGROUND_PORT` (4700 unless you change it). Before every connection, both sides prove that they can read `access-key` in `~/.replayground`, which only your user can. The key itself is never sent. A program that cannot prove it gets nothing, and the SDK takes no commands from it.
- **Secrets.** Passwords, tokens, keys, cookies, card numbers and similar values are replaced with `[masked]` inside your app's process, before anything is sent.
- **Replaying a request.** This needs its real cookies and signature. They are encrypted with AES-256-GCM. The key is in `~/.replayground/key`, or in `REPLAYGROUND_HOME`, and only your user can read it. Changed text is refused.
- **Rows for saved tests.** To save a test, the SDK asks your database again for the rows that a job read. The recorded SQL may contain what a stranger wrote, so it only asks a single plain `select` that uses well-known functions, with values sent apart from the SQL, in a read-only transaction.
- **Hostile input.** Request bodies come from strangers. Everything that reads them is tested for the time it takes on large input, and runs on its own thread with a memory limit.

## What it does not protect

- **Masking is a safety net, not a promise.** It works by field names and by known shapes of secrets. A secret with an ordinary name and an ordinary shape is shown, such as a password of several words in a log line, or a sign-in code in the text of an email. Add names to `mask` in `replayground.config`. When that file cannot be read, the SDK stays off, so nothing leaves without your names. Names, email addresses and other personal data are shown on purpose, because they explain failures.
- **Programs that run as you.** They can read your key files, as they can read the rest of your files.
- **Add-ons** run inside your app, like any other package.
- **Replaying a job runs your code again**, with everything that it changes. The README lists what a held replay keeps back.
