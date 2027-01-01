// Entry point of the test server on Vercel Functions. No port, no worker: each request is answered,
// then whatever background work has come due is done before the function is allowed to sleep.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { waitUntil } from '@vercel/functions';
import { buildApp } from './app.ts';
import { config } from './config.ts';
import { tick } from './jobs.ts';

if (!config.demo) throw new Error('This build is the test server: set DEMO_SERVER=1');
const ready = buildApp().then(async (app) => { await app.ready(); return app; });

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const app = await ready;
  // The catch-all route hands over the path in ?__path=.
  const url = new URL(req.url ?? '/', 'http://local');
  const path = url.searchParams.get('__path');
  if (path !== null) {
    url.searchParams.delete('__path');
    req.url = `/${path.replace(/^\/+/, '')}${url.search}`;
  }
  const closed = new Promise<void>((resolve) => res.once('close', () => resolve()));
  waitUntil(closed.then(() => tick(app.log)));
  app.server.emit('request', req, res);
}
