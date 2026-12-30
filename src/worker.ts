// The background worker as its own process. Run as many as the load needs.
import { startWorker } from './jobs.ts';
import { closeCache } from './lib/cache.ts';
import { closeDb } from './lib/db.ts';

const stop = startWorker({ error: (o, msg) => console.error(msg, o) });
console.log('worker started');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await stop();
    await closeDb();
    await closeCache();
    process.exit(0);
  });
}
