import { db } from '../db/database.js';
import { parse, now } from './core.js';

export function blockedBetween(viewer, owner) {
  return !!(viewer && owner && viewer !== owner && db.prepare('SELECT 1 FROM shared_blocks WHERE (user_id=? AND target_id=?) OR (user_id=? AND target_id=?)').get(viewer,owner,owner,viewer));
}
export const activeAccount = id => !!db.prepare('SELECT 1 FROM users WHERE id=? AND is_active=1').get(id);
const follows = (viewer, owner) => !!db.prepare('SELECT 1 FROM shared_follows WHERE user_id=? AND target_id=?').get(viewer,owner);
const contacts = (viewer, owner) => !!db.prepare('SELECT 1 FROM shared_contacts a JOIN shared_contacts b ON b.owner_id=a.contact_id AND b.contact_id=a.owner_id JOIN users v ON v.id=a.owner_id JOIN users t ON t.id=a.contact_id WHERE a.owner_id=? AND a.contact_id=? AND v.phone_verified=1 AND t.phone_verified=1').get(viewer,owner);
function storyAudience(viewer, row) {
  if (!activeAccount(row.owner_id) || blockedBetween(viewer,row.owner_id)) return false;
  if (viewer === row.owner_id) return true;
  const privacy = db.prepare('SELECT hidden_users_json,close_friends_json FROM shared_story_privacy WHERE user_id=?').get(row.owner_id);
  if (parse(privacy?.hidden_users_json,[]).includes(viewer)) return false;
  if (row.audience === 'everyone') return true;
  if (!viewer) return false;
  return (row.audience === 'followers' && follows(viewer,row.owner_id)) || (row.audience === 'contacts' && contacts(viewer,row.owner_id)) || (row.audience === 'followers_contacts' && (follows(viewer,row.owner_id) || contacts(viewer,row.owner_id))) || (row.audience === 'close_friends' && parse(privacy?.close_friends_json,[]).includes(viewer));
}
// A reshare cannot expand the original audience, outlive it, or bypass a block
// or moderation decision on any ancestor. Bound traversal; fail closed on cycles.
export function storyVisible(viewer, row) {
  const seen = new Set();
  while (row && seen.size < 20) {
    if (!row.active || row.expires_at <= now() || seen.has(row.id) || !storyAudience(viewer,row)) return false;
    seen.add(row.id);
    if (!row.reshared_from_id) return true;
    row = db.prepare('SELECT * FROM shared_stories WHERE id=?').get(row.reshared_from_id);
  }
  return false;
}
export function socialVisible(viewer,row) {
  const seen = new Set();
  while (row && seen.size < 20) {
    if (!row.active || seen.has(row.id) || !activeAccount(row.author_id) || blockedBetween(viewer,row.author_id)) return false;
    seen.add(row.id);
    if (!row.reposted_from_id) return true;
    row = db.prepare('SELECT * FROM shared_social_posts WHERE id=?').get(row.reposted_from_id);
  }
  return false;
}
