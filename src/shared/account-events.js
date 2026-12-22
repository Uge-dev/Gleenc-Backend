import { db } from '../db/database.js';
import { id, now, json } from './core.js';

// Immutable account milestones: retries or profile refreshes do not reset read state.
export function accountEvent(userId, kind, data = {}) {
  if (!['welcome', 'email-verified', 'tier-approved', 'verification-submitted'].includes(kind))
    throw new Error('Unsupported account event.');
  const target = kind === 'tier-approved' || kind === 'verification-submitted'
    ? `${userId}:tier:${Number(data.tier)}` : userId;
  const copy = {
    welcome: {title:'Welcome to Gleenc',body:'Discover products, connect with sellers and complete your profile to get started.'},
    'email-verified': {title:'Email verified',body:'Your email address has been confirmed. Continue with your account verification when you are ready.'},
    'tier-approved': {title:`Tier ${Number(data.tier)} verified`,body:'Your verification level has been updated. View your current selling limits in Verification.'},
    'verification-submitted': {title:`Tier ${Number(data.tier)} submitted`,body:'Your documents are under review. We will notify you when a decision is available.'},
  }[kind];
  const timestamp = now();
  const result = db.prepare(`INSERT INTO shared_notifications
    (id,user_id,kind,target_id,actors_json,data_json,created_at,updated_at)
    VALUES(?,?,?,?,'[]',?,?,?) ON CONFLICT(user_id,kind,target_id) DO NOTHING`)
    .run(id('notification'), userId, kind, target, json({...data,...copy}), timestamp, timestamp);
  return result.changes === 1;
}
