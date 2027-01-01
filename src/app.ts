import cors from '@fastify/cors';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from 'fastify';
import { checkTestServer, config } from './config.ts';
import { AppError } from './contract/errors.ts';
import { routes, type Route, type RouteId } from './contract/routes.ts';
import { verifyAccess, type Identity } from './lib/auth.ts';
import { cacheGet, cacheReady, hit } from './lib/cache.ts';
import { db, one, primary } from './lib/db.ts';
import type { Ctx, Handlers } from './lib/http.ts';
import { sha256, uuid } from './lib/ids.ts';
import { gauge, observe, render } from './lib/metrics.ts';
import { adminHandlers } from './modules/admin.ts';
import { authHandlers } from './modules/auth.ts';
import { backofficeHandlers } from './modules/backoffice.ts';
import { catalogueHandlers } from './modules/catalogue.ts';
import { customerHandlers } from './modules/customer.ts';
import { fileHandlers } from './modules/files.ts';
import { financeHandlers } from './modules/finance.ts';
import { opsHandlers } from './modules/ops.ts';
import { orderHandlers } from './modules/orders.ts';
import { partnerHandlers } from './modules/partner.ts';
import { paymentHandlers } from './modules/payments.ts';
import { supportHandlers } from './modules/support.ts';
import { vendorHandlers } from './modules/vendor.ts';
import { billingHandlers } from './modules/billing.ts';
import { shopworkHandlers } from './modules/shopwork.ts';
import { growthHandlers } from './modules/growth.ts';

export const handlers: Handlers = {
  ...authHandlers, ...catalogueHandlers, ...customerHandlers, ...orderHandlers, ...paymentHandlers, ...fileHandlers,
  ...partnerHandlers, ...adminHandlers, ...backofficeHandlers, ...financeHandlers, ...opsHandlers, ...supportHandlers, ...vendorHandlers, ...billingHandlers, ...shopworkHandlers, ...growthHandlers,
};

declare module 'fastify' {
  interface FastifyRequest { identity?: Identity; rawBody?: Buffer; startedAt?: number }
}

/** Requests per minute. Sensitive public endpoints are far tighter than browsing. */
const TIGHT: Partial<Record<RouteId, number>> = { otpRequest: 10, otpVerify: 20, staffLogin: 10, staffMfa: 20, refresh: 30 };

const optional = (s: any) => Object.getOwnPropertySymbols(s).some((k) => s[k] === 'Optional');
const objectSchema = (props: Record<string, any>) => ({
  type: 'object',
  properties: props,
  required: Object.entries(props).filter(([, s]) => !optional(s)).map(([k]) => k),
  additionalProperties: false,
});

async function limit(req: FastifyRequest, id: RouteId, identity: Identity | undefined) {
  if (config.rateLimitOff || id === 'paymentWebhook') return;
  const tight = TIGHT[id];
  const who = identity?.id ?? req.ip;
  const { count, ttl } = await hit(tight ? `rl:${id}:${req.ip}` : `rl:all:${who}`, 60);
  if (count > (tight ?? (identity ? 600 : 1200))) {
    req.server.log.warn({ route: id }, 'rate limited');
    throw new AppError('RATE_LIMITED', undefined, { retryAfterSeconds: ttl });
  }
}

async function authenticate(req: FastifyRequest, route: Route): Promise<Identity | undefined> {
  if (route.auth === 'public') return undefined;
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    if (route.auth === 'optional') return undefined;
    throw new AppError('UNAUTHENTICATED');
  }
  const identity = await verifyAccess(header.slice(7));
  if (await cacheGet(`revoked:${identity.sessionId}`)) throw new AppError('UNAUTHENTICATED');
  if (route.auth !== 'optional' && !route.auth.includes(identity.role)) throw new AppError('FORBIDDEN');
  return identity;
}

/** A helper works the shop and never sees money. Done for every answer, so that no new field can slip through. */
function hideMoney(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(hideMoney);
  if (!v || typeof v !== 'object' || Object.getPrototypeOf(v) !== Object.prototype) return v; // replies already sent, dates
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /Paise$|^payoutAccountMasked$/.test(k) && typeof x !== 'object' ? null : hideMoney(x)]));
}

/** Same user, same key, same request: the first answer is returned again and nothing is done twice. */
async function idempotent(c: Ctx, run: (c: Ctx) => Promise<unknown>): Promise<unknown> {
  const key = c.req.headers['idempotency-key'];
  if (typeof key !== 'string' || key.length < 8 || key.length > 100) throw new AppError('IDEMPOTENCY_KEY_REQUIRED');
  const userId = c.user!.id;
  const hash = sha256(`${c.req.method} ${c.req.url.split('?')[0]} ${JSON.stringify(c.body ?? {})}`);
  const claimed = await one(db, 'INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING key', [userId, key, hash]);
  if (!claimed) {
    const prior = await one(db, 'SELECT request_hash, status, response, created_at FROM idempotency_keys WHERE user_id = $1 AND key = $2', [userId, key]);
    if (prior && prior.request_hash !== hash) throw new AppError('IDEMPOTENCY_MISMATCH');
    if (prior?.status) return prior.response;
    // A crashed first attempt may be taken over after a minute; until then it is still running.
    const taken = await one(db, "UPDATE idempotency_keys SET created_at = now() WHERE user_id = $1 AND key = $2 AND status IS NULL AND created_at < now() - interval '1 minute' RETURNING key", [userId, key]);
    if (!taken) throw new AppError('IDEMPOTENCY_IN_PROGRESS');
  }
  try {
    const out = await run(c);
    await db.query('UPDATE idempotency_keys SET status = 200, response = $3 WHERE user_id = $1 AND key = $2', [userId, key, JSON.stringify(out)]);
    return out;
  } catch (e) {
    await db.query('DELETE FROM idempotency_keys WHERE user_id = $1 AND key = $2 AND status IS NULL', [userId, key]);
    throw e;
  }
}

/** Connection trouble, not a fault in the request: the same call is expected to work shortly. */
const lostDatabase = (err: { code?: string; message?: string }) =>
  ['57P01', '57P03', '53300', 'ECONNREFUSED', 'ECONNRESET'].includes(err.code ?? '') || /connection terminated|timeout exceeded when trying to connect/i.test(err.message ?? '');

export async function buildApp(): Promise<FastifyInstance> {
  checkTestServer();
  const app = Fastify({
    logger: {
      level: config.logLevel,
      redact: ['req.headers.authorization', 'req.headers.cookie'],
      // Signed file links and codes must not land in logs.
      serializers: { req: (r: any) => ({ method: r.method, url: r.url.split('?')[0], ip: r.ip }) },
    },
    genReqId: () => uuid(),
    trustProxy: process.env.TRUST_PROXY === '1' || !!process.env.VERCEL,
    bodyLimit: 3 * 1024 * 1024,
    requestTimeout: 30_000,
    ajv: { customOptions: { removeAdditional: true, coerceTypes: 'array', useDefaults: true, strict: false } },
  });

  await app.register(cors, { origin: config.corsOrigins, methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'], maxAge: 86400, exposedHeaders: ['retry-after'] });

  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body: Buffer, done) => {
    req.rawBody = body;
    if (!body.length) return done(null, {});
    try { done(null, JSON.parse(body.toString('utf8'))); } catch { done(new AppError('VALIDATION', 'The body is not valid JSON.'), undefined); }
  });
  app.addContentTypeParser(['application/pdf', 'image/jpeg', 'image/png', 'application/octet-stream'], { parseAs: 'buffer', bodyLimit: 8 * 1024 * 1024 }, (req, body: Buffer, done) => {
    req.rawBody = body;
    done(null, {});
  });

  app.addHook('onRequest', async (req, reply) => {
    req.startedAt = performance.now();
    reply.headers({ 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' });
  });
  app.addHook('onResponse', async (req, reply) => {
    observe(req.method, req.routeOptions.url ?? 'unmatched', reply.statusCode, performance.now() - (req.startedAt ?? 0));
  });

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    let e: AppError;
    const raw = err as any;
    if (err instanceof AppError) e = err;
    else if (raw.validation) e = new AppError('VALIDATION', undefined, raw.validation.map((v: any) => ({ field: v.instancePath || v.params?.missingProperty, message: v.message })));
    else if (raw.code === '23505') e = new AppError('CONFLICT');
    else if (raw.code === '23503') e = new AppError('VALIDATION', 'A referenced record does not exist.');
    else if (raw.code === '22P02' || raw.code === '22007' || raw.code === '22008') e = new AppError('VALIDATION', 'A value is not in the expected format.');
    else if (raw.statusCode >= 400 && raw.statusCode < 500) e = new AppError('VALIDATION', raw.message);
    else if (lostDatabase(raw)) {
      req.log.error({ err }, 'database unavailable');
      e = new AppError('UNAVAILABLE', undefined, { retryAfterSeconds: 2 });
    } else {
      req.log.error({ err }, 'request failed');
      e = new AppError('INTERNAL');
    }
    const retry = (e.details as any)?.retryAfterSeconds;
    if (retry) reply.header('retry-after', retry);
    reply.status(e.status).type('application/json').send(JSON.stringify({ error: { code: e.code, message: e.message, details: e.details, requestId: req.id } }));
  });
  app.setNotFoundHandler((req, reply) => reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'No such endpoint.', requestId: req.id } }));

  for (const [id, route] of Object.entries(routes) as [RouteId, Route][]) {
    const run = handlers[id];
    if (!run) throw new Error(`Contract route ${id} has no handler`);
    const freeForm = Object.keys(route.response as object).length === 0;
    app.route({
      method: route.method,
      url: route.path,
      schema: {
        ...(route.body && !route.raw && Object.keys(route.body).length ? { body: objectSchema(route.body) } : {}),
        ...(route.query ? { querystring: objectSchema(route.query) } : {}),
        ...(freeForm ? {} : { response: { 200: route.response } }),
      },
      // Sign-in is checked before the request is examined, so strangers learn nothing from validation messages.
      onRequest: async (req) => {
        req.identity = await authenticate(req, route);
        await limit(req, id, req.identity);
      },
      handler: async (req, reply) => {
        const c: Ctx = { req, reply, user: req.identity, params: req.params as any, query: req.query, body: req.body ?? {} };
        const out = await (route.idem ? idempotent(c, run) : run(c));
        return req.identity?.role === 'helper' ? hideMoney(out) : out;
      },
    });
  }

  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async (_req, reply) => {
    const database = await primary.query('SELECT 1').then(() => true, () => false);
    const cache = await cacheReady();
    if (!database) reply.status(503); // without the cache we still serve, more slowly
    return { database, cache };
  });
  gauge('db_pool_total', () => primary.totalCount);
  gauge('db_pool_waiting', () => primary.waitingCount);
  gauge('outbox_pending', async () => (await one(db, 'SELECT count(*)::int AS n FROM outbox WHERE done_at IS NULL'))!.n);
  gauge('exceptions_open', async () => (await one(db, "SELECT count(*)::int AS n FROM exceptions WHERE status = 'open'"))!.n);
  app.get('/metrics', async (req, reply) => {
    const token = process.env.METRICS_TOKEN;
    if ((config.production || config.demo) && (!token || req.headers.authorization !== `Bearer ${token}`)) return reply.status(404).send();
    reply.type('text/plain; version=0.0.4');
    return render();
  });

  return app;
}
