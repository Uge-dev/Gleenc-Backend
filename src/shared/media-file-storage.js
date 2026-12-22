import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { db } from '../db/database.js';
import { env } from '../config/env.js';
import { HttpError } from '../lib/http-error.js';
import { mediaKey, encryptMedia, decryptMedia, MAX_PRIVATE_MEDIA_BYTES } from './media-payload-crypto.js';

export const privateRoot = path.resolve(process.env.SHARED_PRIVATE_STORAGE_PATH || path.join(path.dirname(env.databasePath), 'private-assets'));
export const databaseMediaStorage = process.env.SHARED_PRIVATE_STORAGE === 'database';
if (databaseMediaStorage) {
  if (env.databaseProvider !== 'postgres' && env.nodeEnv !== 'test') {
    throw new Error('Database-backed private media requires PostgreSQL.');
  }
  mediaKey();
}
export const PUBLIC_MEDIA_KINDS = new Set(['image', 'video', 'avatar', 'cover', 'review']);

export function cloudMediaUrl(value, cloudName = env.cloudinaryCloudName) {
  try {
    const url = new URL(value);
    const parts = url.pathname.split('/');
    if (url.protocol === 'https:' && url.hostname === 'res.cloudinary.com' &&
        !url.username && !url.password && !url.port && !url.search && !url.hash &&
        cloudName && parts[1] === cloudName && ['image', 'video'].includes(parts[2]) &&
        parts[3] === 'upload' && parts.length > 4) return url.href;
  } catch {}
  return null;
}

// Must be called in the same transaction that inserts the owning media row.
export function saveMediaPayload(mediaId, buffer) {
  if (buffer.length > MAX_PRIVATE_MEDIA_BYTES) throw new HttpError(413, 'Private file exceeds the hosted 16 MB limit.');
  const payload = encryptMedia(mediaId, buffer);
  db.prepare('INSERT INTO shared_media_payloads(media_id,iv,tag,ciphertext) VALUES(?,?,?,?)')
    .run(mediaId, payload.iv, payload.tag, payload.ciphertext);
}

export async function localMediaFile(row) {
  if (!row?.private_path) return null;
  const target = path.resolve(row.private_path);
  if (!target.startsWith(privateRoot + path.sep)) return null;
  try {
    const realRoot = await fs.realpath(privateRoot);
    const real = await fs.realpath(target);
    if (!real.startsWith(realRoot + path.sep) || !(await fs.stat(real)).isFile()) return null;
    return real;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function fetchCloudMedia(url) {
  const limit = 20 * 1024 * 1024;
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(12000) });
  if (!response.ok || Number(response.headers.get('content-length') || 0) > limit || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new HttpError(404, 'Media preview unavailable.');
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > limit) throw new HttpError(413, 'Media preview too large.');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}

// Only call after the route has verified the requesting user's permission.
// Restores encrypted files in a short-lived 0700 directory for range requests
// and FFmpeg. The temporary plaintext is never published or retained.
export async function withMediaFile(row, callback, { allowPublicCloud = false } = {}) {
  const local = await localMediaFile(row);
  if (local) return callback(local);
  const mediaId = row?.id || row?.media_id;
  const payload = mediaId && db.prepare('SELECT iv,tag,ciphertext FROM shared_media_payloads WHERE media_id=?').get(mediaId);
  let buffer;
  if (payload) {
    try { buffer = decryptMedia(mediaId, payload); }
    catch { throw new HttpError(503, 'Private media could not be restored.'); }
    if (Number.isFinite(Number(row.bytes)) && buffer.length !== Number(row.bytes)) throw new HttpError(503, 'Private media integrity check failed.');
  } else if (allowPublicCloud && PUBLIC_MEDIA_KINDS.has(row?.kind)) {
    const url = cloudMediaUrl(row.public_url);
    if (url) buffer = await fetchCloudMedia(url);
  }
  if (!buffer) throw new HttpError(404, 'File unavailable.');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gleenc-private-media-'));
  try {
    const target = path.join(dir, 'asset');
    await fs.writeFile(target, buffer, { mode: 0o600, flag: 'wx' });
    return await callback(target);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
