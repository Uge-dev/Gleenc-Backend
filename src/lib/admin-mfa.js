import crypto from 'node:crypto';
import { db } from '../db/database.js';
import { env } from '../config/env.js';
import { HttpError } from './http-error.js';

export const ADMIN_ABSOLUTE_MS = 8 * 60 * 60 * 1000;
export const ADMIN_IDLE_MS = 15 * 60 * 1000;
export const ADMIN_STEP_UP_MS = 10 * 60 * 1000;
export const adminMfaRequired = () => env.isProduction || process.env.ADMIN_MFA_REQUIRED === 'true';
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function decodeStaffSecret(value) {
  // Accept only canonical, unpadded Base32 of 160-bit random secrets.
  if (typeof value !== 'string' || !/^[A-Z2-7]{32}$/.test(value)) return null;
  let accumulator=0,bits=0;const bytes=[];
  for(const char of value){accumulator=(accumulator<<5)|alphabet.indexOf(char);bits+=5;if(bits>=8){bits-=8;bytes.push((accumulator>>bits)&255);}}
  return Buffer.from(bytes);
}
function configuredSecrets() {
  try {
    const raw=JSON.parse(process.env.ADMIN_MFA_TOTP_SECRETS || '{}');
    if(!raw || Array.isArray(raw) || typeof raw!=='object')return null;
    const entries=new Map(),seeds=new Set();
    for(const [email,secret] of Object.entries(raw)){
      if(email!==email.toLowerCase() || email.length>254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !decodeStaffSecret(secret) || seeds.has(secret))return null;
      seeds.add(secret);entries.set(email,secret);
    }
    return entries;
  } catch {return null;}
}
export function staffSecret(email) {
  const value=configuredSecrets()?.get(String(email||'').trim().toLowerCase());
  return value ? decodeStaffSecret(value) : null;
}
function fingerprint(secret){return crypto.createHash('sha256').update(secret).digest('hex');}
export function totpCode(secret, step, digits=6) {
  const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(step));
  const mac=crypto.createHmac('sha1',secret).update(counter).digest();
  const offset=mac[mac.length-1]&15;
  return String((mac.readUInt32BE(offset)&0x7fffffff) % 10**digits).padStart(digits,'0');
}
const proofs=new WeakMap();
// Only call under the locked staff account transaction. A previous time step
// (including a concurrent login on another instance) cannot be consumed again.
export function consumeStaffTotp(user, code, at=Date.now()) {
  const secret=staffSecret(user.email);
  if(!secret)return {kind:'configuration'};
  if(typeof code!=='string'||!/^\d{6}$/.test(code))return {kind:'invalid'};
  const current=Math.floor(at/30000),mark=fingerprint(secret),previous=db.prepare('SELECT * FROM shared_admin_mfa_codes WHERE user_id=?').get(user.id);
  const last=previous?.seed_fingerprint===mark?Number(previous.last_step):-1;
  let matched=-1;
  for(const step of [current-1,current,current+1]){
    if(step>=0 && crypto.timingSafeEqual(Buffer.from(totpCode(secret,step)),Buffer.from(code)) && step>last)matched=Math.max(matched,step);
  }
  if(matched<0)return {kind:'invalid'};
  db.prepare('INSERT INTO shared_admin_mfa_codes(user_id,seed_fingerprint,last_step) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET seed_fingerprint=excluded.seed_fingerprint,last_step=excluded.last_step').run(user.id,mark,matched);
  const proof={};proofs.set(proof,{userId:user.id,mark,at});return {kind:'accepted',proof};
}
export function bindStaffSession(user, sessionId, proof) {
  if(!adminMfaRequired())return;
  const consumed=proof && proofs.get(proof);if(proof)proofs.delete(proof);
  const secret=staffSecret(user.email);
  if(!consumed || consumed.userId!==user.id || !secret || consumed.mark!==fingerprint(secret) || Math.abs(Date.now()-consumed.at)>10000)throw new HttpError(403,'Administrator authentication requires a fresh authenticator code.');
  db.prepare('INSERT INTO shared_admin_mfa_sessions(session_id,user_id,seed_fingerprint,verified_at) VALUES(?,?,?,?)').run(sessionId,user.id,consumed.mark,new Date(consumed.at).toISOString());
}
export function staffSessionProof(session, at=Date.now()) {
  if(!session || session.role!=='admin'||!session.email_verified)return null;
  const created=Date.parse(session.session_created_at),last=Date.parse(session.session_last_used_at || session.session_created_at),changed=Date.parse(session.last_password_change_at);
  if(!Number.isFinite(created)||!Number.isFinite(last)||created>at||last>at||at-created>=ADMIN_ABSOLUTE_MS||at-last>=ADMIN_IDLE_MS||(Number.isFinite(changed)&&changed>created))return null;
  if(!adminMfaRequired())return {verifiedAt:created};
  const secret=staffSecret(session.email);
  if(!secret)return null;
  const proof=db.prepare('SELECT seed_fingerprint,verified_at FROM shared_admin_mfa_sessions WHERE session_id=? AND user_id=?').get(session.session_id,session.user_id);
  const verifiedAt=Date.parse(proof?.verified_at);
  if(!proof || proof.seed_fingerprint!==fingerprint(secret)||!Number.isFinite(verifiedAt)||verifiedAt>at||Math.abs(created-verifiedAt)>10000)return null;
  return {verifiedAt};
}
export function staffStepUpFresh(auth, at=Date.now()) {
  const verified=auth?.admin_mfa_verified_at;
  return Number.isFinite(verified)&&verified<=at&&at-verified<ADMIN_STEP_UP_MS;
}
