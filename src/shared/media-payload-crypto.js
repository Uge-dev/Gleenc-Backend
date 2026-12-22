import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const MAX_PRIVATE_MEDIA_BYTES = 16 * 1024 * 1024;
const algorithm = 'aes-256-gcm';

export function mediaKey(value = process.env.SHARED_MEDIA_ENCRYPTION_KEY) {
  if (!/^[0-9a-f]{64}$/i.test(value || '')) {
    throw new Error('SHARED_MEDIA_ENCRYPTION_KEY must be a persistent 32-byte hexadecimal key.');
  }
  return Buffer.from(value, 'hex');
}

export function encryptMedia(mediaId, buffer, key = mediaKey()) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_PRIVATE_MEDIA_BYTES) {
    throw new Error('Private file exceeds the durable storage size limit.');
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv(algorithm, key, iv);
  cipher.setAAD(Buffer.from('gleenc-private-media:v1:' + mediaId));
  const ciphertext = Buffer.concat([cipher.update(buffer), cipher.final()]).toString('base64');
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext };
}

export function decryptMedia(mediaId, record, key = mediaKey()) {
  if (!record || typeof record.ciphertext !== 'string' || record.ciphertext.length > Math.ceil(MAX_PRIVATE_MEDIA_BYTES / 3) * 4) {
    throw new Error('Private file payload missing or too large.');
  }
  const iv = Buffer.from(record.iv, 'base64');
  const tag = Buffer.from(record.tag, 'base64');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid encrypted media metadata.');
  const decipher = createDecipheriv(algorithm, key, iv);
  decipher.setAAD(Buffer.from('gleenc-private-media:v1:' + mediaId));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(record.ciphertext, 'base64')), decipher.final()]);
}
