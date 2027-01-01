import bcrypt from 'bcryptjs';
import { db, transaction } from '../db/database.js';
import { HttpError } from '../lib/http-error.js';
import { lockUsers, now } from './core.js';
// Persistent per-account attempt limit shared by bank changes and withdrawals.
// Reserve the attempt before asynchronous password verification.
export async function verifyFinancialPassword(userId,password) {
  if(typeof password!=='string' || !password || Buffer.byteLength(password,'utf8')>72)
    throw new HttpError(403,'Confirm your current account password.');
  const user=transaction(()=>{
    lockUsers([userId]);
    const account=db.prepare("SELECT is_active,password_hash FROM users WHERE id=?").get(userId);
    if(!account?.is_active)throw new HttpError(403,'Account not available.');
    const t=Date.now(), row=db.prepare("SELECT * FROM shared_payout_account_attempts WHERE user_id=?").get(userId);
    const count=row && t-Date.parse(row.window_at)<15*60_000 ? Number(row.attempts):0;
    if(count>=5)throw new HttpError(429,'Too many financial authentication attempts. Try again later.');
    db.prepare("INSERT INTO shared_payout_account_attempts(user_id,window_at,attempts) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET window_at=excluded.window_at,attempts=excluded.attempts").run(userId,count?row.window_at:now(),count+1);
    return account;
  });
  if(!(await bcrypt.compare(password,user.password_hash)))throw new HttpError(403,'Confirm your current account password.');
  return user.password_hash;
}
export function assertFinancialPasswordCurrent(userId,verifiedHash) {
  const current=db.prepare("SELECT is_active,password_hash FROM users WHERE id=?").get(userId);
  if(!current?.is_active || current.password_hash!==verifiedHash)throw new HttpError(401,'Account credentials changed. Confirm your password again.');
}
