import bcrypt from 'bcryptjs';
import { db, transaction } from '../db/database.js';
import { HttpError } from '../lib/http-error.js';
import { adminMfaRequired, consumeStaffTotp } from '../lib/admin-mfa.js';
import { createSession, deleteSessionsForUser } from '../lib/session.js';
import { logAdminAudit } from './audit-log.service.js';

const dummyHash = '$2b$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW';
const MAX_ATTEMPTS=5, WINDOW=15*60000;
function failure(userId,state,at) {
  const old=Date.parse(state?.first_failure_at),same=Number.isFinite(old)&&at-old<WINDOW;
  const count=(same?Number(state.failed_count):0)+1,first=new Date(same?old:at).toISOString();
  const lock=count>=MAX_ATTEMPTS?new Date(at+WINDOW).toISOString():'';
  db.prepare('INSERT INTO shared_admin_login_limits(user_id,failed_count,first_failure_at,locked_until) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET failed_count=excluded.failed_count,first_failure_at=excluded.first_failure_at,locked_until=excluded.locked_until').run(userId,count,first,lock);
  return lock?{status:429,message:'Too many staff sign-in attempts. Wait 15 minutes.'}:{status:401,message:'Invalid administrator credentials or authenticator code.'};
}
export async function authenticateAdmin({email,password,otp},meta={}) {
  const address=typeof email==='string'?email.trim().toLowerCase():'';
  if(!address||address.length>254||typeof password!=='string'||!password||Buffer.byteLength(password)>72)throw new HttpError(422,'Enter the administrator email and password.');
  const before=db.prepare("SELECT * FROM users WHERE role='admin' AND LOWER(email)=? LIMIT 1").get(address);
  const valid=await bcrypt.compare(password,before?.password_hash||dummyHash);
  if(!before)throw new HttpError(401,'Invalid administrator credentials or authenticator code.');
  const result=transaction(()=>{
    // Serialize credential verification, replay state, login limits and cookie
    // creation against password rotation, competing logins and revocation.
    db.prepare('UPDATE users SET updated_at=updated_at WHERE id=?').run(before.id);
    const user=db.prepare('SELECT * FROM users WHERE id=?').get(before.id),at=Date.now();
    if(!user||user.role!=='admin'||!user.is_active||!user.email_verified)return {status:401,message:'Invalid administrator credentials or authenticator code.'};
    const state=db.prepare('SELECT * FROM shared_admin_login_limits WHERE user_id=?').get(user.id);
    if(Date.parse(state?.locked_until)>at)return {status:429,message:'Too many staff sign-in attempts. Wait 15 minutes.'};
    if(!valid||user.password_hash!==before.password_hash||user.email.toLowerCase()!==address)return failure(user.id,state,at);
    let proof;
    if(adminMfaRequired()){
      const checked=consumeStaffTotp(user,otp,at);
      if(checked.kind==='configuration')return {status:503,message:'Administrator authenticator is not configured. Contact the deployment owner.'};
      if(checked.kind!=='accepted')return failure(user.id,state,at);
      proof=checked.proof;
    }
    db.prepare('DELETE FROM shared_admin_login_limits WHERE user_id=?').run(user.id);
    deleteSessionsForUser(user.id);
    const session=createSession(user.id,{...meta,portal:'admin',adminMfaProof:proof});
    return {session,user};
  });
  if(!result.session){
    // Record known-account failed attempts; never log the password, OTP or seed.
    logAdminAudit({adminId:before.id,action:'admin_login_rejected',targetType:'admin',targetId:before.id,summary:'Administrator sign-in rejected.',metadata:{status:result.status},...meta});
    throw new HttpError(result.status,result.message);
  }
  logAdminAudit({adminId:before.id,action:'admin_login',targetType:'admin',targetId:before.id,summary:'Administrator signed in.',metadata:{mfa:adminMfaRequired()},...meta});
  return result;
}
