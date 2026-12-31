// Small helpers over TypeBox so the route list stays readable.
import { Type, type TSchema, type TObject, type TProperties } from '@sinclair/typebox';

export const S = Type.String();
export const Id = Type.String({ description: 'Opaque id (UUID).' });
export const Int = Type.Integer();
export const Num = Type.Number();
export const Bool = Type.Boolean();
export const Time = Type.String({ description: 'ISO 8601 timestamp, UTC.' });
export const HHMM = Type.String({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: 'Time of day in India, HH:MM.' });
export const Day = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Calendar day in India time, YYYY-MM-DD.' });
export const Paise = Type.Integer({ description: 'Money in integer paise (₹1 = 100).' });
export const Phone = Type.String({ pattern: '^\\+91[6-9]\\d{9}$', description: 'Indian mobile as +91XXXXXXXXXX.' });
export const Lat = Type.Number({ minimum: -90, maximum: 90 });
export const Lng = Type.Number({ minimum: -180, maximum: 180 });

export const text = (max: number, min = 0) => Type.String({ minLength: min, maxLength: max });
export const range = (min: number, max: number) => Type.Integer({ minimum: min, maximum: max });
export const oneOf = <T extends string>(values: readonly T[]) => Type.Unsafe<T>({ type: 'string', enum: [...values] });
export const list = <T extends TSchema>(item: T, max?: number) => Type.Array(item, max ? { maxItems: max } : {});
export const opt = <T extends TSchema>(s: T) => Type.Optional(s);
/** Response object: fields not listed here are removed from the response, which is what keeps private data private. */
export const obj = <T extends TProperties>(p: T) => Type.Object(p, { additionalProperties: false });
/** Free-form JSON, only for settings and diagnostic details. */
export const json = Type.Unsafe<any>({});
export function nullable<T extends TSchema>(s: T) {
  const x = s as any;
  if (typeof x.type !== 'string') return Type.Union([s, Type.Null()]);
  const extra = x.enum ? { enum: [...x.enum, null] } : {};
  return Type.Unsafe<any>({ ...x, ...extra, type: [x.type, 'null'] });
}
export const page = <T extends TSchema>(item: T) => obj({ items: list(item), nextCursor: nullable(S) });
export const items = <T extends TSchema>(item: T) => obj({ items: list(item) });
export const ok = obj({ ok: Bool });
export const pageQuery = { cursor: opt(text(200)), limit: opt(range(1, 100)) };
export type { TSchema, TObject };
