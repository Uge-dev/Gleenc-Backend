import crypto from 'node:crypto';
import { compatibleBrowserOrigins } from './public-mobile-origin.js';
import { db, transaction } from '../db/database.js';
import { HttpError } from '../lib/http-error.js';
import { lockUsers, now } from './core.js';
import { requestDeletion } from './account.js';
import { sendAccountDeletionLink } from '../services/email.service.js';

const hash = token => crypto.createHash('sha256').update(token).digest('hex');
const invalid = () => new HttpError(400, 'This deletion link is invalid or expired. Request a new link.');
export function deletionOrigin() {
  try {
    const u = new URL(process.env.ACCOUNT_DELETION_ORIGIN || process.env.SHARE_PUBLIC_ORIGIN || process.env.RENDER_EXTERNAL_URL || '');
    if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
    if (u.protocol === 'https:' || (process.env.NODE_ENV !== 'production' && u.protocol === 'http:' && ['localhost','127.0.0.1'].includes(u.hostname))) return u.origin;
  } catch {}
  return null;
}
export const deletionOrigins = () => compatibleBrowserOrigins(deletionOrigin());
export function assertDeletionOrigin(origin) {
  if (!deletionOrigins().includes(origin)) throw new HttpError(403, 'Use the official GleencIt account deletion page.');
}
// Only the emailed proof can identify the account to the confirmation endpoint.
// Never return the token, account identity, or whether email was sent to the browser.
export async function issueDeletionLink(email, { send = sendAccountDeletionLink } = {}) {
  const origin = deletionOrigin();
  if (!origin) throw new HttpError(503, 'Account deletion service is unavailable.');
  const normalized = String(email || '').trim().toLowerCase();
  const account = db.prepare("SELECT id FROM users WHERE email=? AND is_active=1 AND role IN ('buyer','seller')").get(normalized);
  if (!account) return;
  const token = crypto.randomBytes(32).toString('hex');
  const reservation = transaction(() => {
    lockUsers([account.id]);
    const user = db.prepare("SELECT id,email,is_active,role FROM users WHERE id=?").get(account.id);
    if (!user?.is_active || user.email !== normalized || !['buyer','seller'].includes(user.role)) return false;
    const old = db.prepare('SELECT * FROM shared_deletion_challenges WHERE user_id=?').get(user.id);
    const time = Date.now();
    if (old && time - Date.parse(old.requested_at) < 60_000) return false;
    const newWindow = !old || time - Date.parse(old.window_at) >= 3600_000;
    if (!newWindow && Number(old.send_count) >= 5) return false;
    const stamp = now();
    db.prepare(`INSERT INTO shared_deletion_challenges(user_id,email,token_hash,expires_at,requested_at,window_at,send_count,attempts)
      VALUES(?,?,?,?,?,?,?,0) ON CONFLICT(user_id) DO UPDATE SET email=excluded.email,token_hash=excluded.token_hash,
      expires_at=excluded.expires_at,requested_at=excluded.requested_at,window_at=excluded.window_at,send_count=excluded.send_count,attempts=0`)
      .run(user.id,user.email,hash(token),new Date(time+15*60_000).toISOString(),stamp,newWindow?stamp:old.window_at,newWindow?1:Number(old.send_count)+1);
    return true;
  });
  if (!reservation) return;
  const url = new URL('/account-deletion/confirm', origin);
  url.searchParams.set('token', token);
  await send({to:normalized,url:url.href});
}
export async function confirmDeletionLink(token, password) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw invalid();
  const digest = hash(token);
  // Reserve a guess before expensive password comparison. Invalid attempts survive restart.
  const row = transaction(() => {
    const claim = db.prepare("UPDATE shared_deletion_challenges SET attempts=attempts+1 WHERE token_hash=? AND expires_at>? AND attempts<5").run(digest,now());
    if (claim.changes!==1) throw invalid();
    return db.prepare('SELECT user_id FROM shared_deletion_challenges WHERE token_hash=?').get(digest);
  });
  return requestDeletion(row.user_id,{password,confirm:'DELETE'},{challengeHash:digest});
}
