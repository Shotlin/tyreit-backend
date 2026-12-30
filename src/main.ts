import { buildApp } from './app.ts';
import { config } from './config.ts';
import { startWorker } from './jobs.ts';
import { closeCache } from './lib/cache.ts';
import { closeDb } from './lib/db.ts';

const app = await buildApp();
await app.listen({ port: config.port, host: config.host });
// On a development machine one process is enough. In production the worker runs on its own.
const stopWorker = !config.production && process.env.EMBEDDED_WORKER !== '0' ? startWorker(app.log) : null;

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await app.close(); // finishes requests in flight first
    await stopWorker?.();
    await closeDb();
    await closeCache();
    process.exit(0);
  });
}
