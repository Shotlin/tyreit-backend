import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RouteId } from '../contract/routes.ts';
import { AppError } from '../contract/errors.ts';
import type { Identity } from './auth.ts';
import type { Actor } from './records.ts';

export interface Ctx {
  req: FastifyRequest;
  reply: FastifyReply;
  /** Set for every non-public route (and for optional ones when a token was sent). */
  user: Identity | undefined;
  params: Record<string, string>;
  query: any;
  body: any;
}
export type Handlers = Partial<Record<RouteId, (c: Ctx) => Promise<unknown>>>;

export function me(c: Ctx): Identity {
  if (!c.user) throw new AppError('UNAUTHENTICATED');
  return c.user;
}
export function partnerId(c: Ctx): string {
  const u = me(c);
  if (!u.partnerId) throw new AppError('FORBIDDEN');
  return u.partnerId;
}
export const actor = (c: Ctx): Actor => ({ id: c.user?.id ?? null, role: c.user?.role ?? 'guest', ip: c.req.ip });
export const found = <T>(row: T): NonNullable<T> => {
  if (row === undefined || row === null) throw new AppError('NOT_FOUND');
  return row;
};
export const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
/** Path ids that are not UUIDs can never match a row. */
export const uuidParam = (c: Ctx, name = 'id') => {
  const v = c.params[name] ?? '';
  if (!isUuid(v)) throw new AppError('NOT_FOUND');
  return v;
};
