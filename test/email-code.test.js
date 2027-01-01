import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gleenc-email-code-'));
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_PROVIDER: 'sqlite', DATABASE_URL: '',
  DATABASE_PATH: path.join(directory, 'test.sqlite'),
  UPLOADS_PATH: path.join(directory, 'uploads'),
  SHARED_PRIVATE_STORAGE_PATH: path.join(directory, 'private'),
  STORAGE_PROVIDER: 'local', JWT_SECRET: 'email-code-isolated-test-secret-at-least-forty-eight-characters',
  AUTO_VERIFY_AUTH: 'false', PAYMENT_PROVIDER: 'local', EMAIL_PROVIDER: 'brevo-api',
  BREVO_API_KEY: 'test-only', EMAIL_FROM: 'test@gleenc.test',
  SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '',
  FRONTEND_URL: 'http://localhost:5173', AUTH_LINK_ORIGIN: 'http://localhost:4000',
});
const emails = [];
let failDelivery = false;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  assert.equal(String(url), 'https://api.brevo.com/v3/smtp/email');
  const email = JSON.parse(options.body);
  if (failDelivery) return new Response(JSON.stringify({ message: 'provider unavailable' }), { status: 503 });
  emails.push(email);
  return new Response(JSON.stringify({ messageId: 'test-message' }), { status: 201 });
};
const { app } = await import('../src/app.js');
const { db } = await import('../src/db/database.js');
const { requestEmailCode, verifyEmailCode } = await import('../src/services/email-code.service.js');
const accounts = {};
let accountSequence = 0;
const codeFor = email => {
  const mail = emails.findLast(value => value.to[0].email === email);
  assert(mail, 'Verification email should be delivered');
  return mail.textContent.match(/code is: (\d{6})/)[1];
};
async function account(name) {
  const email = name + '@email-code.test';
  // Required and unique in the current registration contract; no SMS is sent.
  const phone = '+234801234' + String(++accountSequence).padStart(4, '0');
  const response = await request(app).post('/api/v2/auth/register').send({
    name, email, phone, password: 'StrongPassword123!', client: 'mobile',
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  await new Promise(resolve => setImmediate(resolve));
  const value = { ...response.body.data, email, response: response.body };
  accounts[name] = value;
  return value;
}
const call = (who, route, body = {}) => request(app).post('/api/v2' + route)
  .set('Authorization', 'Bearer ' + accounts[who].session.accessToken).send(body);
const ageRequest = userId => db.prepare("UPDATE email_verification_codes SET last_requested_at=? WHERE user_id=?")
  .run(new Date(Date.now() - 61_000).toISOString(), userId);
const wrongCode = code => code === '000000' ? '111111' : '000000';

test('registration delivers six digits but never exposes the code or plain digest in API responses', async () => {
  const first = await account('first');
  await account('other');
  const code = codeFor(first.email);
  assert.equal(first.user.emailVerified, false);
  assert(!JSON.stringify(first.response).includes('"code":'));
  const row = db.prepare('SELECT * FROM email_verification_codes WHERE user_id=?').get(first.user.id);
  assert.match(row.code_digest, /^[a-f0-9]{64}$/);
  assert.notEqual(row.code_digest, code);
  assert(Date.parse(row.expires_at) > Date.now());
  assert(Date.parse(row.expires_at) <= Date.now() + 600_000);
  assert.equal((await request(app).post('/api/v2/auth/email-code/verify').send({ code })).status, 401);
  const crossAccount = await call('other', '/auth/email-code/verify', { code });
  // Random codes can coincide; account binding is proven by distinct keyed digests as well.
  const otherCode = codeFor(accounts.other.email);
  if (otherCode !== code) assert.equal(crossAccount.status, 422);
  else assert.equal(crossAccount.status, 200);
  assert.equal(db.prepare('SELECT email_verified FROM users WHERE id=?').get(first.user.id).email_verified, 0);
});

test('wrong and malformed attempts commit, the correct code verifies only its owner, and replay is rejected', async () => {
  const first = accounts.first;
  const code = codeFor(first.email);
  assert.equal((await call('first', '/auth/email-code/verify', { code: wrongCode(code) })).status, 422);
  assert.equal((await call('first', '/auth/email-code/verify', { code: 'abc' })).status, 422);
  assert.equal(db.prepare('SELECT attempts FROM email_verification_codes WHERE user_id=?').get(first.user.id).attempts, 2);
  const result = await call('first', '/auth/email-code/verify', { code });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.user.emailVerified, true);
  assert.equal(db.prepare('SELECT code_digest FROM email_verification_codes WHERE user_id=?').get(first.user.id).code_digest, '');
  assert.equal((await call('first', '/auth/email-code/verify', { code })).status, 409);
  assert.equal((await call('first', '/auth/email-code')).body.data.alreadyVerified, true);
});

test('resends enforce cooldown, replace delivered codes, and preserve the old code on delivery failure', async () => {
  const user = await account('resend');
  const oldCode = codeFor(user.email);
  assert.equal((await call('resend', '/auth/email-code')).status, 429);
  ageRequest(user.user.id);
  failDelivery = true;
  const failed = await call('resend', '/auth/email-code');
  failDelivery = false;
  assert.equal(failed.status, 502);
  const oldRow = db.prepare('SELECT * FROM email_verification_codes WHERE user_id=?').get(user.user.id);
  assert.equal(oldRow.pending_id, '');
  // The successfully delivered code is retained when a provider rejects a resend.
  assert.equal(verifyEmailCode(user.user.id, { code: oldCode }).user.emailVerified, true);
  const replacement = await account('replacement');
  const before = codeFor(replacement.email);
  ageRequest(replacement.user.id);
  const sent = await call('replacement', '/auth/email-code');
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.data.resendAfterSeconds, 60);
  const after = codeFor(replacement.email);
  if (before !== after) assert.throws(() => verifyEmailCode(replacement.user.id, { code: before }), e => e.status === 422);
  assert.equal(verifyEmailCode(replacement.user.id, { code: after }).user.emailVerified, true);
});

test('five wrong guesses lock a challenge; expiry and per-account send/guess windows are enforced', async () => {
  const user = await account('limits');
  const code = codeFor(user.email);
  for (let i = 0; i < 5; i++) assert.throws(() => verifyEmailCode(user.user.id, { code: wrongCode(code) }), e => e.status === 422);
  assert.throws(() => verifyEmailCode(user.user.id, { code }), e => e.status === 429);
  ageRequest(user.user.id);
  await requestEmailCode(user.user.id);
  const current = codeFor(user.email);
  db.prepare('UPDATE email_verification_codes SET verify_count=20 WHERE user_id=?').run(user.user.id);
  assert.throws(() => verifyEmailCode(user.user.id, { code: current }), e => e.status === 429);
  db.prepare('UPDATE email_verification_codes SET verify_count=0,expires_at=? WHERE user_id=?')
    .run(new Date(Date.now() - 1).toISOString(), user.user.id);
  assert.throws(() => verifyEmailCode(user.user.id, { code: current }), e => e.status === 422);
  ageRequest(user.user.id);
  db.prepare('UPDATE email_verification_codes SET send_count=5 WHERE user_id=?').run(user.user.id);
  await assert.rejects(requestEmailCode(user.user.id), e => e.status === 429);
});

test('changed-email and inactive accounts cannot verify a previously issued code', async () => {
  const user = await account('changed');
  const code = codeFor(user.email);
  db.prepare('UPDATE users SET email=? WHERE id=?').run('new@email-code.test', user.user.id);
  assert.throws(() => verifyEmailCode(user.user.id, { code }), e => e.status === 422);
  db.prepare('UPDATE users SET is_active=0 WHERE id=?').run(user.user.id);
  assert.throws(() => verifyEmailCode(user.user.id, { code }), e => e.status === 404);
});

test('legacy email links still verify without requiring an app deep link', async () => {
  const user = await account('legacy');
  const email = emails.findLast(value => value.to[0].email === user.email);
  const token = email.textContent.match(/token=([A-Za-z0-9_-]+)/)[1];
  await request(app).get('/api/v2/auth/verification-link?token=' + token).expect(200);
  assert.equal(db.prepare('SELECT email_verified FROM users WHERE id=?').get(user.user.id).email_verified, 0);
  await request(app).post('/api/auth/verify-email').send({ token }).expect(200);
  assert.equal(db.prepare('SELECT email_verified FROM users WHERE id=?').get(user.user.id).email_verified, 1);
});

test('simultaneous submissions consume the code only once', async () => {
  const user = await account('parallel');
  const code = codeFor(user.email);
  const results = await Promise.all([
    call('parallel', '/auth/email-code/verify', { code }),
    call('parallel', '/auth/email-code/verify', { code }),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
});

test.after(() => { globalThis.fetch = originalFetch; });
