// The import hook of OpenTelemetry, which puts a file of its own in front of every ES module.
import { register } from 'node:module';
register('import-in-the-middle/hook.mjs', import.meta.url);
