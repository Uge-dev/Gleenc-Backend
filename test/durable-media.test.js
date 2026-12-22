import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gleenc-durable-media-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_PROVIDER: 'sqlite', DATABASE_PATH: path.join(directory, 'test.sqlite'),
  SHARED_PRIVATE_STORAGE: 'database', SHARED_MEDIA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  SHARED_PRIVATE_STORAGE_PATH: path.join(directory, 'private'), STORAGE_PROVIDER: 'local',
  JWT_SECRET: 'durable-media-tests-secret-at-least-forty-eight-characters', AUTO_VERIFY_AUTH: 'true',
  PAYMENT_PROVIDER: 'local', EMAIL_PROVIDER: '', SMTP_HOST: '', BREVO_API_KEY: '', FRONTEND_URL: 'http://localhost:5173',
});
delete process.env.MEDIA_SECURITY_MODE;
const { app } = await import('../src/app.js');
const { db } = await import('../src/db/database.js');
const { TERMS_VERSION } = await import('../src/shared/core.js');
const { decryptMedia, encryptMedia, mediaKey } = await import('../src/shared/media-payload-crypto.js');
const { cloudMediaUrl } = await import('../src/shared/media-file-storage.js');
test.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
const api = (who, method, url) => {
  const req = request(app)[method]('/api/v2' + url);
  return who ? req.set('Authorization', 'Bearer ' + who) : req;
};
async function register(name, phone) {
  const res = await api(null, 'post', '/auth/register').send({name, email: name.toLowerCase()+'@durable.test', phone, password:'DurableTest123!', client:'mobile'});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const token = res.body.data.session.accessToken;
  assert.equal((await api(token, 'post', '/me/terms').send({version:TERMS_VERSION})).status, 200);
  return token;
}

test('durable storage restores exact plaintext and removes temporary files', async () => {
  const { storeMedia } = await import('../src/shared/media.js');
  const { withMediaFile } = await import('../src/shared/media-file-storage.js');
  const timestamp = new Date().toISOString();
  db.prepare("INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").run('durable-test-owner','Test Owner','direct@durable.test','unused','buyer',timestamp,timestamp);
  const bytes=Buffer.from('%PDF-1.4\nDirect storage test\n%%EOF');
  const uploaded=await storeMedia('durable-test-owner',{buffer:bytes,originalname:'test.pdf'},'digital');
  const row=db.prepare('SELECT * FROM shared_media WHERE id=?').get(uploaded.id);
  assert.equal(row.private_path,'');
  let restored;
  await withMediaFile(row, async filename=>{restored=filename;assert.deepEqual(fs.readFileSync(filename),bytes);});
  assert.equal(fs.existsSync(restored),false);
  const encrypted=db.prepare('SELECT * FROM shared_media_payloads WHERE media_id=?').get(uploaded.id);
  assert.deepEqual(decryptMedia(uploaded.id,encrypted),bytes);
  db.prepare('UPDATE shared_media_payloads SET tag=? WHERE media_id=?').run(Buffer.alloc(16).toString('base64'),uploaded.id);
  await assert.rejects(()=>withMediaFile(row,()=>{}),e=>e.status===503);
  db.prepare('DELETE FROM shared_media WHERE id=?').run(uploaded.id);
  assert.equal(db.prepare('SELECT * FROM shared_media_payloads WHERE media_id=?').get(uploaded.id),undefined);
});

test('encrypted file payload survives absence of local files and access control remains enforced', async () => {
  const owner = await register('Owner', '+2348012345081'), outsider = await register('Outsider', '+2348012345082');
  const bytes = Buffer.from('%PDF-1.4\nPrivate test file\n%%EOF');
  const upload = await api(owner, 'post', '/media').field('kind','digital').attach('file', bytes, 'a.pdf');
  assert.equal(upload.status, 200, JSON.stringify(upload.body));
  const id = upload.body.data.id;
  const row = db.prepare('SELECT * FROM shared_media WHERE id=?').get(id);
  const encrypted = db.prepare('SELECT iv,tag,ciphertext FROM shared_media_payloads WHERE media_id=?').get(id);
  assert.equal(row.private_path, '');
  assert.equal(row.public_url, '');
  assert.equal(fs.existsSync(process.env.SHARED_PRIVATE_STORAGE_PATH), false);
  assert.notEqual(encrypted.ciphertext, bytes.toString('base64'));
  assert.deepEqual(decryptMedia(id, encrypted), bytes);
  assert.throws(() => decryptMedia('different-record', encrypted));
  assert.throws(() => decryptMedia(id, encrypted, randomBytes(32)));
  const url = '/media/' + id + '/private';
  assert.equal((await api(null, 'get', url)).status, 401);
  assert.equal((await api(outsider, 'get', url)).status, 404);
  assert.equal((await api(null, 'get', '/media/'+id+'/public')).status, 404);
  const full = await api(owner, 'get', url).buffer(true).parse((res, cb) => { const chunks=[]; res.on('data', x=>chunks.push(x));res.on('end',()=>cb(null,Buffer.concat(chunks))); });
  assert.equal(full.status, 200);
  assert.deepEqual(full.body, bytes);
  assert.match(full.headers['cache-control'], /no-store/);
  const range = await api(owner, 'get', url).set('Range', 'bytes=0-3').buffer(true).parse((res, cb) => { const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>cb(null,Buffer.concat(chunks))); });
  assert.equal(range.status, 206);
  assert.deepEqual(range.body, bytes.subarray(0,4));
  db.prepare('UPDATE shared_media_payloads SET tag=? WHERE media_id=?').run(Buffer.alloc(16).toString('base64'), id);
  assert.equal((await api(owner, 'get', url)).status, 503);
});
test('cloud URLs are restricted to the configured HTTPS account', () => {
  assert.ok(cloudMediaUrl('https://res.cloudinary.com/test/image/upload/v1/a.webp','test'));
  for (const url of ['http://res.cloudinary.com/test/image/upload/a','https://res.cloudinary.com/other/image/upload/a','https://res.cloudinary.com.evil.test/test/image/upload/a','https://res.cloudinary.com/test/image/authenticated/a','https://user@res.cloudinary.com/test/image/upload/a']) assert.equal(cloudMediaUrl(url,'test'), null);
});
test('crypto round-trip encrypts bytes and validates key', () => {
  const key=mediaKey(), payload=encryptMedia('a',Buffer.from('private bytes'),key);
  assert.deepEqual(decryptMedia('a',payload,key),Buffer.from('private bytes'));
  assert.throws(()=>mediaKey('bad'));
});
