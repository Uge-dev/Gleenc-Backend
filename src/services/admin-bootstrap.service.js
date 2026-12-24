import bcrypt from 'bcryptjs';
import { db, transaction } from '../db/database.js';
import { createId } from '../lib/ids.js';
import { validatePasswordStrength } from '../lib/password-policy.js';
import { deleteSessionsForUser } from '../lib/session.js';
import { logAdminAudit } from './audit-log.service.js';

/** Opt-in, one-time environment provisioning. Never grant admin to an existing customer. */
export function bootstrapAdminFromEnv(config = process.env) {
  if (config.ADMIN_BOOTSTRAP_ENABLED !== 'true') return 'disabled';
  const email = String(config.ADMIN_BOOTSTRAP_EMAIL || '').trim().toLowerCase();
  const password = String(config.ADMIN_BOOTSTRAP_PASSWORD || '');
  const rotate = config.ADMIN_BOOTSTRAP_ROTATE_PASSWORD === 'true';
  const requestId = String(config.ADMIN_BOOTSTRAP_REQUEST_ID || 'initial').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
      password.length < 12 || Buffer.byteLength(password, 'utf8') > 72 ||
      !validatePasswordStrength(password).valid ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(requestId) || (rotate && requestId === 'initial')) {
    throw new Error('Invalid admin bootstrap configuration');
  }

  return transaction(() => {
    if (db.prepare('SELECT 1 FROM shared_admin_bootstrap_runs WHERE email=? AND request_id=?').get(email, requestId))
      return 'already-applied';

    let existing = db.prepare('SELECT * FROM users WHERE LOWER(email)=?').get(email);
    if (existing) {
      // Lock the existing account before reading its credentials for a rotation.
      db.prepare('UPDATE users SET updated_at=updated_at WHERE id=?').run(existing.id);
      existing = db.prepare('SELECT * FROM users WHERE id=?').get(existing.id);
      if (existing.role !== 'admin' || Number(existing.is_active) !== 1 || Number(existing.email_verified) !== 1)
        throw new Error('Admin bootstrap cannot modify this account');
      if (bcrypt.compareSync(password, existing.password_hash)) {
        db.prepare('INSERT INTO shared_admin_bootstrap_runs(email,request_id,created_at) VALUES(?,?,?)').run(email, requestId, new Date().toISOString());
        return 'already-configured';
      }
      if (!rotate) return 'existing-password-unchanged';
    }

    const now = new Date().toISOString();
    const passwordHash = bcrypt.hashSync(password, 12);
    const adminId = existing?.id || createId('usr');
    if (existing) {
      db.prepare('UPDATE users SET password_hash=?,last_password_change_at=?,updated_at=? WHERE id=?').run(passwordHash, now, now, adminId);
      deleteSessionsForUser(adminId);
    } else {
      db.prepare(`
        INSERT INTO users(id,name,email,password_hash,role,campus,phone,avatar_url,is_active,email_verified,email_verified_at,
          phone_verified,phone_verified_at,failed_login_count,locked_until,last_login_at,last_password_change_at,created_at,updated_at)
        VALUES(?,'GleencIt Admin',?,?,'admin','','',NULL,1,1,?,0,NULL,0,NULL,NULL,?,?,?)
      `).run(adminId, email, passwordHash, now, now, now, now);
    }
    db.prepare('INSERT INTO shared_admin_bootstrap_runs(email,request_id,created_at) VALUES(?,?,?)').run(email, requestId, now);
    logAdminAudit({
      adminId, action: existing ? 'admin_bootstrap_password_rotated' : 'admin_bootstrap_created',
      targetType: 'user', targetId: adminId, summary: existing ? 'Password rotated through one-time environment bootstrap.' : 'Admin created through one-time environment bootstrap.',
      metadata: { requestId }, userAgent: 'bootstrap-admin-env',
    });
    return existing ? 'password-rotated' : 'created';
  });
}
