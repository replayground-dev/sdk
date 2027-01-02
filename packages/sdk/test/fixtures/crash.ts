// Ends in the way that the address asks for. With CRASH set, it ends before it listens.
import { createServer } from 'node:http';

if (process.env.CRASH !== undefined) throw new Error('Stopped at the start');
if (process.env.RETHROWS !== undefined)
  process.on('unhandledRejection', (error) => {
    throw error;
  });
if (process.env.SURVIVES !== undefined) process.on('uncaughtException', () => undefined);
const server = createServer((request, response) => {
  if (request.url === '/timer')
    setTimeout(() => {
      throw new Error('Thrown in a timer');
    }, 5);
  else if (request.url === '/late') {
    response.end('ok');
    void Promise.reject(new Error('Nobody waited'));
  } else if (request.url === '/exit') process.exit(3);
  else if (request.url === '/hang')
    request.resume().on('end', () => {
      for (;;);
    });
  else if (request.url === '/killed') setTimeout(() => process.kill(process.pid, 'SIGKILL'), 250);
}).listen(0, '127.0.0.1', () => console.log(`ready ${server.address().port}`));
