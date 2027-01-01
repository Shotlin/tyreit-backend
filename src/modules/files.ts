// Uploads go to private storage (local disk here, S3 in AWS); downloads need a short-lived signed link.
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { config } from '../config.ts';
import { AppError } from '../contract/errors.ts';
import { db, one, type Db } from '../lib/db.ts';
import { found, me, uuidParam, type Handlers } from '../lib/http.ts';
import { hmac, safeEqual, sha256, uuid } from '../lib/ids.ts';

const LINK_SECONDS = 600;
export function fileLink(id: string): string {
  const exp = Math.floor(Date.now() / 1000) + LINK_SECONDS;
  return `${config.publicUrl}/v1/files/${id}?exp=${exp}&sig=${hmac(config.signingSecret, `file:${id}:${exp}`)}`;
}

/** The bytes must be what the header claims, whatever the client says. */
const MAGIC: Record<string, (b: Buffer) => boolean> = {
  'application/pdf': (b) => b.subarray(0, 5).toString() === '%PDF-',
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
};

export async function storeFile(q: Db, ownerId: string, partnerId: string | null, purpose: string, type: string, body: Buffer): Promise<string> {
  const id = uuid();
  const path = `${purpose}/${id.slice(0, 8)}/${id}`;
  const inDatabase = config.fileStore === 'database';
  if (!inDatabase) {
    await mkdir(dirname(resolve(config.fileDir, path)), { recursive: true });
    await writeFile(resolve(config.fileDir, path), body, { flag: 'wx' });
  }
  await q.query('INSERT INTO files (id, owner_id, partner_id, purpose, content_type, size, sha256, path, content) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [id, ownerId, partnerId, purpose, type, body.length, sha256(body), path, inDatabase ? body : null]);
  return id;
}

export const fileHandlers: Handlers = {
  async fileUpload(c) {
    const user = me(c);
    const type = String(c.req.headers['content-type']).split(';')[0]!;
    const body = c.req.rawBody;
    if (!body?.length || !MAGIC[type]?.(body)) throw new AppError('VALIDATION', 'Send a PDF, JPEG or PNG file as the request body with its Content-Type.');
    const today = (await one(db, "SELECT count(*)::int AS n FROM files WHERE owner_id = $1 AND created_at > now() - interval '1 day'", [user.id]))!.n;
    if (today >= 200) throw new AppError('RATE_LIMITED', 'Too many uploads today.', { retryAfterSeconds: 3600 });
    return { fileId: await storeFile(db, user.id, user.partnerId, c.query.purpose, type, body) };
  },
  async fileGet(c) {
    const id = uuidParam(c);
    const { exp, sig } = c.query;
    if (exp < Date.now() / 1000 || !safeEqual(hmac(config.signingSecret, `file:${id}:${exp}`), sig)) throw new AppError('SIGNATURE_INVALID');
    const f = found(await one(db, 'SELECT * FROM files WHERE id = $1', [id]));
    c.reply.header('content-disposition', `inline; filename="${id}.${f.content_type.split('/')[1]}"`).type(f.content_type);
    return c.reply.send(f.content ?? createReadStream(resolve(config.fileDir, f.path)));
  },
};

/** The bytes of a stored file, wherever it is kept. */
export async function fileBytes(q: Db, id: string): Promise<Buffer | null> {
  const f = await one(q, 'SELECT path, content FROM files WHERE id = $1', [id]);
  return f ? (f.content ?? readFile(resolve(config.fileDir, f.path))) : null;
}

/** A file may be attached only by the person (or partner business) who uploaded it. */
export async function ownFiles(userId: string, partnerId: string | null, ids: string[] | undefined) {
  for (const id of ids ?? []) {
    found(await one(db, 'SELECT 1 FROM files WHERE id = $1 AND (owner_id = $2 OR ($3::uuid IS NOT NULL AND partner_id = $3))', [id, userId, partnerId]));
  }
  return ids ?? [];
}
