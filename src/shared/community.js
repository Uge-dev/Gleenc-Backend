import { logOperationalError } from "../lib/operational-log.js";
import fs from "node:fs/promises";
import { localMediaFile } from "./media-file-storage.js";
import { storyReplyPreview } from "./story-preview.js";
import { z } from "zod";
import { db, transaction } from "../db/database.js";
import { HttpError } from "../lib/http-error.js";
import { id, now, json, parse, page, assertUser, assertUnblocked, assertTerms, notify, lockUsers } from "./core.js";
import { ownedMedia } from "./media.js";
import { person } from "./social.js";
import { directConversation, sendChat } from "./chat.js";
import { assertSafeText } from "./content-policy.js";
import { activeAccount, blockedBetween, storyVisible, socialVisible } from "./community-visibility.js";

const AUDIENCES = new Set(["everyone", "followers", "followers_contacts", "contacts", "close_friends"]);
const storyExpiry = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
const mediaRows = (ids, ownerId) => ids.map((mediaId) => db.prepare("SELECT * FROM shared_media WHERE id=? AND owner_id=? AND scan_status='clean' AND kind IN ('image','video') AND access_scope NOT IN ('story','legacy_story')").get(mediaId, ownerId)).filter(Boolean);
const storySettings = (userId) => {
  const row = db.prepare("SELECT audience,allow_reshare FROM shared_story_settings WHERE user_id=?").get(userId);
  const privacy = db.prepare("SELECT close_friends_json,hidden_users_json FROM shared_story_privacy WHERE user_id=?").get(userId);
  return { audience: AUDIENCES.has(row?.audience) ? row.audience : "everyone", allowReshare: row ? !!row.allow_reshare : true,
    closeFriends: parse(privacy?.close_friends_json, []), hiddenUsers: parse(privacy?.hidden_users_json, []) };
};
const follows = (viewerId, targetId) => !!db.prepare("SELECT 1 FROM shared_follows WHERE user_id=? AND target_id=?").get(viewerId, targetId);
export function inviteCollaborator(userId, targetId) {
  assertTerms(userId);
  if (userId === targetId) throw new HttpError(422, "Choose another account.");
  assertUser(targetId); assertUnblocked(userId, targetId);
  if (follows(targetId, userId)) return { alreadyFollowing: true };
  notify(targetId, "collaboration_invite", userId, userId, { message: "Follow me to collaborate on a social post." });
  return { invited: true };
}
const contact = (viewerId, targetId) => !!db.prepare("SELECT 1 FROM shared_contacts a JOIN shared_contacts b ON b.owner_id=a.contact_id AND b.contact_id=a.owner_id JOIN users v ON v.id=a.owner_id JOIN users t ON t.id=a.contact_id WHERE a.owner_id=? AND a.contact_id=? AND v.phone_verified=1 AND t.phone_verified=1").get(viewerId, targetId);


function storyView(row, viewerId) {
  const owner = person(row.owner_id, viewerId);
  const media = db.prepare("SELECT id,kind,mime_type,public_url FROM shared_media WHERE id=? AND scan_status='clean'").get(row.media_id);
  return {
    id: row.id, owner, media: media ? { id: media.id, kind: media.kind, url: `/api/v2/stories/${row.id}/media` } : null,
    caption: row.caption, audience: row.audience, allowReshare: !!row.allow_reshare, createdAt: row.created_at, expiresAt: row.expires_at,
    isReshare: !!row.reshared_from_id, originalStoryId: row.reshared_from_id || null,
    liked: !!db.prepare("SELECT 1 FROM shared_story_likes WHERE story_id=? AND user_id=?").get(row.id, viewerId),
    likeCount: Number(db.prepare("SELECT COUNT(*) AS count FROM shared_story_likes WHERE story_id=?").get(row.id).count),
    viewCount: row.owner_id === viewerId ? Number(db.prepare("SELECT COUNT(*) AS count FROM shared_story_views WHERE story_id=?").get(row.id).count) : undefined,
    viewed: row.owner_id === viewerId || !!db.prepare("SELECT 1 FROM shared_story_views WHERE story_id=? AND user_id=?").get(row.id, viewerId),
    reshared: !!db.prepare("SELECT 1 FROM shared_stories WHERE owner_id=? AND reshared_from_id=? LIMIT 1").get(viewerId, row.id),
  };
}

export function getStorySettings(userId) { return storySettings(userId); }
export function saveStorySettings(userId, raw) {
  assertTerms(userId);
  const previous = storySettings(userId);
  const parsed = z.object({ audience: z.enum(["everyone", "followers", "followers_contacts", "contacts", "close_friends"]), allowReshare: z.boolean(), closeFriends: z.array(z.string()).max(500).optional(), hiddenUsers: z.array(z.string()).max(500).optional() }).strict().parse(raw);
  const input = { ...parsed, closeFriends: parsed.closeFriends ?? previous.closeFriends, hiddenUsers: parsed.hiddenUsers ?? previous.hiddenUsers };
  for (const targetId of [...input.closeFriends, ...input.hiddenUsers]) { assertUser(targetId); if (targetId === userId) throw new HttpError(422, 'Choose another account.'); }
  db.prepare("INSERT INTO shared_story_settings(user_id,audience,allow_reshare,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET audience=excluded.audience,allow_reshare=excluded.allow_reshare,updated_at=excluded.updated_at").run(userId, input.audience, input.allowReshare ? 1 : 0, now());
  db.prepare("INSERT INTO shared_story_privacy(user_id,close_friends_json,hidden_users_json) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET close_friends_json=excluded.close_friends_json,hidden_users_json=excluded.hidden_users_json").run(userId, json([...new Set(input.closeFriends)]), json([...new Set(input.hiddenUsers)]));
  return { ...input };
}

export function listStories(viewerId, query = {}) {
  const p = page(query);
  const search = String(query.q || '').trim().toLocaleLowerCase().slice(0, 80);
  // Offset refers to raw rows. Keep reading when private stories are skipped so
  // one user's many story items cannot hide the next user's stories.
  const visible = [];
  let offset = p.offset;
  let exhausted = false;
  while (visible.length < p.limit && !exhausted) {
    const batch = db.prepare("SELECT * FROM shared_stories WHERE active=1 AND expires_at>? ORDER BY created_at DESC,id DESC LIMIT 100 OFFSET ?").all(now(), offset);
    exhausted = batch.length < 100;
    for (const row of batch) {
      offset++;
      if ((!query.ownerId || row.owner_id === query.ownerId) && storyVisible(viewerId, row)) {
        const owner = search ? person(row.owner_id, viewerId) : null;
        if (!search || `${owner?.name || ''} ${owner?.username || ''}`.toLocaleLowerCase().includes(search)) visible.push(row);
      }
      if (visible.length === p.limit) break;
    }
  }
  return { stories: visible.map((row) => storyView(row, viewerId)), nextOffset: exhausted && visible.length < p.limit ? null : offset };
}

export function getStory(viewerId, storyId) {
  const row = db.prepare("SELECT * FROM shared_stories WHERE id=? AND active=1 AND expires_at>?").get(storyId, now());
  if (!row || !storyVisible(viewerId, row)) throw new HttpError(404, 'Story not found.');
  return storyView(row, viewerId);
}

// Re-check the complete current story audience for every byte request,
// including range requests; a stale feed response is not authorization.
export function storyMedia(viewerId, storyId) {
  const story = db.prepare("SELECT * FROM shared_stories WHERE id=?").get(storyId);
  if (!viewerId || !activeAccount(viewerId) || !story || !storyVisible(viewerId,story)) throw new HttpError(404,'Story media unavailable.');
  const media = db.prepare("SELECT m.* FROM shared_media m JOIN users u ON u.id=m.owner_id WHERE m.id=? AND m.scan_status='clean' AND u.is_active=1 AND m.kind IN ('image','video')").get(story.media_id);
  if (!media) throw new HttpError(404,'Story media unavailable.');
  return media;
}

export function viewStory(viewerId, storyId) {
  const story = db.prepare("SELECT * FROM shared_stories WHERE id=? AND active=1 AND expires_at>?").get(storyId, now());
  if (!story || !storyVisible(viewerId, story)) throw new HttpError(404, 'Story not found.');
  if (viewerId !== story.owner_id) db.prepare("INSERT INTO shared_story_views(story_id,user_id,created_at) VALUES(?,?,?) ON CONFLICT(story_id,user_id) DO NOTHING").run(storyId, viewerId, now());
  return { views: Number(db.prepare("SELECT COUNT(*) AS count FROM shared_story_views WHERE story_id=?").get(storyId).count) };
}

export function storyViewers(ownerId, storyId) {
  const story = db.prepare("SELECT * FROM shared_stories WHERE id=? AND owner_id=? AND active=1 AND expires_at>?").get(storyId, ownerId, now());
  if (!story) throw new HttpError(404, 'Story not found.');
  const views = db.prepare("SELECT user_id,created_at FROM shared_story_views WHERE story_id=?").all(storyId);
  const likes = db.prepare("SELECT user_id,created_at FROM shared_story_likes WHERE story_id=?").all(storyId);
  const reshares = db.prepare("SELECT owner_id AS user_id,created_at FROM shared_stories WHERE reshared_from_id=?").all(storyId);
  const viewers = new Map();
  for (const row of views) viewers.set(row.user_id, { userId: row.user_id, viewedAt: row.created_at, liked: false, reshared: false });
  for (const row of likes) {
    const item = viewers.get(row.user_id) || { userId: row.user_id, viewedAt: row.created_at, liked: false, reshared: false };
    item.liked = true; viewers.set(row.user_id, item);
  }
  for (const row of reshares) {
    const item = viewers.get(row.user_id) || { userId: row.user_id, viewedAt: row.created_at, liked: false, reshared: false };
    item.reshared = true; viewers.set(row.user_id, item);
  }
  return { viewers: [...viewers.values()].sort((a, b) => b.viewedAt.localeCompare(a.viewedAt)).map(item => ({ user: person(item.userId, ownerId), viewedAt: item.viewedAt, liked: item.liked, reshared: item.reshared })) };
}

export function createStory(userId, raw) {
  assertTerms(userId);
  const input = z.object({ mediaId: z.string().min(1).max(140), caption: z.string().trim().max(500).default(""), audience: z.enum(["everyone", "followers", "followers_contacts", "contacts", "close_friends"]).optional(), allowReshare: z.boolean().optional() }).strict().parse(raw);
  assertSafeText(input.caption, "Story text");
  return transaction(()=>{
    db.prepare("UPDATE shared_media SET bytes=bytes WHERE id=? AND owner_id=?").run(input.mediaId,userId);
    const media = ownedMedia(userId, [input.mediaId], ["image", "video"], {story:true})[0];
    const defaults = storySettings(userId);
    const storyId = id("story");
    db.prepare("INSERT INTO shared_stories(id,owner_id,media_id,caption,audience,allow_reshare,reshared_from_id,expires_at,active,created_at) VALUES(?,?,?,?,?,?,NULL,?,1,?)").run(storyId, userId, media.id, input.caption, input.audience || defaults.audience, (input.allowReshare ?? defaults.allowReshare) ? 1 : 0, storyExpiry(), now());
    return storyView(db.prepare("SELECT * FROM shared_stories WHERE id=?").get(storyId), userId);
  });
}

export function likeStory(userId, storyId, active = true) {
  const story = db.prepare("SELECT * FROM shared_stories WHERE id=? AND active=1 AND expires_at>?").get(storyId, now());
  if (!story || !storyVisible(userId, story)) throw new HttpError(404, "Story not found.");
  if (active) {
    db.prepare("INSERT INTO shared_story_likes(story_id,user_id,created_at) VALUES(?,?,?) ON CONFLICT(story_id,user_id) DO NOTHING").run(storyId, userId, now());
    if (story.owner_id !== userId) notify(story.owner_id, "story_like", storyId, userId, { storyId });
  } else db.prepare("DELETE FROM shared_story_likes WHERE story_id=? AND user_id=?").run(storyId, userId);
  return { liked: active };
}

export async function replyToStory(userId, storyId, body, requestKey) {
  const story = db.prepare("SELECT * FROM shared_stories WHERE id=? AND active=1 AND expires_at>?").get(storyId, now());
  if (!story || !storyVisible(userId, story)) throw new HttpError(404, "Story not found.");
  assertSafeText(body, "Story reply");
  const conversation = directConversation(userId, story.owner_id);
  const message = sendChat(userId, conversation.id, { body, storyId }, requestKey);
  const media = db.prepare("SELECT id,kind,bytes,private_path,public_url FROM shared_media WHERE id=? AND scan_status='clean'").get(story.media_id);
  let previewDataUrl = null;
  try { previewDataUrl = await storyReplyPreview(media); } catch { /* A missing thumbnail must not prevent the reply. */ }
  const context = { kind: "story", storyId, caption: story.caption || "", mediaKind: media?.kind || "", previewDataUrl, previewUrl: media?.kind==="image" ? `/api/v2/stories/${story.id}/media` : null, expiresAt: story.expires_at };
  db.prepare("UPDATE messages SET context_snapshot=? WHERE id=? AND conversation_id=?").run(json({...context,caption:"",previewDataUrl:null}), message.id, conversation.id);
  return { ...message, context };
}

export function reshareStory(userId, storyId, raw = {}) {
  assertTerms(userId);
  const original = db.prepare("SELECT * FROM shared_stories WHERE id=? AND active=1 AND expires_at>?").get(storyId, now());
  if (!original || !storyVisible(userId, original)) throw new HttpError(404, "Story not found.");
  if (!original.allow_reshare) throw new HttpError(403, "This story cannot be reshared.");
  if (original.owner_id === userId) throw new HttpError(422, "You cannot reshare your own story.");
  if (db.prepare("SELECT 1 FROM shared_stories WHERE owner_id=? AND reshared_from_id=? LIMIT 1").get(userId, original.id)) throw new HttpError(409, "You already reshared this story.");
  const input = z.object({ caption: z.string().trim().max(500).default("") }).strict().parse(raw);
  assertSafeText(input.caption, "Story text");
  const storyIdNew = id("story");
  db.prepare("INSERT INTO shared_stories(id,owner_id,media_id,caption,audience,allow_reshare,reshared_from_id,expires_at,active,created_at) VALUES(?,?,?,?,?,?,?, ?,1,?)").run(storyIdNew, userId, original.media_id, input.caption, storySettings(userId).audience, storySettings(userId).allowReshare ? 1 : 0, original.id, new Date(Math.min(Date.parse(storyExpiry()),Date.parse(original.expires_at))).toISOString(), now());
  notify(original.owner_id, "story_reshare", original.id, userId, { storyId: storyIdNew });
  return storyView(db.prepare("SELECT * FROM shared_stories WHERE id=?").get(storyIdNew), userId);
}

export function syncContacts(userId, raw) {
  const input = z.object({ phones: z.array(z.string().trim().min(7).max(30)).max(5000) }).strict().parse(raw);
  if (input.phones.length && !db.prepare("SELECT 1 FROM users WHERE id=? AND phone_verified=1").get(userId)) throw new HttpError(403, "Verify your phone number before syncing contacts.");
  const candidates = new Set();
  for (const phone of input.phones) {
    const digits = phone.replace(/\D/g, "");
    if (digits.length < 7 || digits.length > 16) continue;
    candidates.add(phone.replace(/[^+\d]/g, ""));
    candidates.add('+' + digits);
    candidates.add(digits);
    const local = digits.startsWith('234') && digits.length === 13 ? '0' + digits.slice(3) : digits.startsWith('0') && digits.length === 11 ? digits : digits.length === 10 ? '0' + digits : '';
    if (local && /^0[789]\d{9}$/.test(local)) { candidates.add(local); candidates.add('+234' + local.slice(1)); candidates.add('234' + local.slice(1)); }
  }
  const values = [...candidates].filter(Boolean);
  const matched = [];
  for (let offset = 0; offset < values.length; offset += 100) {
    const group = values.slice(offset, offset + 100);
    matched.push(...db.prepare(`SELECT id FROM users WHERE phone IN (${group.map(() => '?').join(',')}) AND phone_verified=1 AND is_active=1 AND id<>?`).all(...group, userId).map(row => row.id));
  }
  transaction(() => {
    db.prepare("DELETE FROM shared_contacts WHERE owner_id=?").run(userId);
    const insert = db.prepare("INSERT OR IGNORE INTO shared_contacts(owner_id,contact_id,created_at) VALUES(?,?,?)");
    for (const targetId of [...new Set(matched)]) insert.run(userId, targetId, now());
  });
  return { matchedCount: new Set(matched).size };
}

function socialPostView(row, viewerId) {
  const original = row.reposted_from_id ? db.prepare("SELECT p.* FROM shared_social_posts p JOIN users u ON u.id=p.author_id WHERE p.id=? AND p.active=1 AND u.is_active=1").get(row.reposted_from_id) : null;
  const media = mediaRows(parse(row.media_ids_json, []), original?.author_id || row.author_id).map((item) => ({ id: item.id, kind: item.kind, url: item.public_url || `/api/v2/media/${item.id}/public` }));
  const collaborators = parse(row.collaborators_json, []).filter(idValue=>db.prepare("SELECT 1 FROM users WHERE id=? AND is_active=1").get(idValue)).map((idValue) => person(idValue, viewerId));
  return { id: row.id, author: person(row.author_id, viewerId), caption: row.caption, hashtags: parse(row.hashtags_json, []), mentions: parse(row.mentions_json, []), collaborators, media, createdAt: row.created_at,
    repostedFromId: original?.id || null, originalAuthor: original ? person(original.author_id, viewerId) : null, quoteText: row.quote_text || '',
    saved: !!(viewerId && db.prepare('SELECT 1 FROM shared_social_saved WHERE post_id=? AND user_id=?').get(row.id, viewerId)),
    counts: { shares: Number(db.prepare("SELECT COUNT(*) AS count FROM shared_social_shares WHERE post_id=?").get(row.id).count), likes: Number(db.prepare("SELECT COUNT(*) AS count FROM shared_social_likes WHERE post_id=?").get(row.id).count), comments: Number(db.prepare("SELECT COUNT(*) AS count FROM shared_social_comments WHERE post_id=? AND deleted_at IS NULL").get(row.id).count), views: Number(db.prepare("SELECT COUNT(DISTINCT user_id) AS count FROM shared_social_views WHERE post_id=?").get(row.id).count), reposts: Number(db.prepare("SELECT COUNT(*) AS count FROM shared_social_posts WHERE reposted_from_id=? AND active=1").get(row.id).count), saves: Number(db.prepare("SELECT COUNT(*) AS count FROM shared_social_saved WHERE post_id=?").get(row.id).count), liked: !!db.prepare("SELECT 1 FROM shared_social_likes WHERE post_id=? AND user_id=?").get(row.id, viewerId) } };
}

function activeSocialPost(viewerId, postId) {
  const row = db.prepare("SELECT p.* FROM shared_social_posts p JOIN users u ON u.id=p.author_id WHERE p.id=? AND p.active=1 AND u.is_active=1").get(postId);
  if (!row) throw new HttpError(404, "Post not found.");
  assertUnblocked(viewerId, row.author_id);
  if (!socialVisible(viewerId,row)) throw new HttpError(404, "Post not found.");
  return row;
}

export function getSocialPost(viewerId, postId) {
  return socialPostView(activeSocialPost(viewerId, postId), viewerId);
}

export function recordSocialShare(userId,postId){
  activeSocialPost(userId,postId);
  db.prepare("INSERT INTO shared_social_shares(post_id,user_id,day,created_at) VALUES(?,?,?,?) ON CONFLICT(post_id,user_id,day) DO NOTHING").run(postId,userId,now().slice(0,10),now());
  return {shares:Number(db.prepare("SELECT COUNT(*) AS count FROM shared_social_shares WHERE post_id=?").get(postId).count)};
}

export function viewSocialPost(viewerId, postId) {
  activeSocialPost(viewerId, postId);
  if (!db.prepare("SELECT 1 FROM shared_social_views WHERE post_id=? AND user_id=? LIMIT 1").get(postId, viewerId)) db.prepare("INSERT INTO shared_social_views(post_id,user_id,day,created_at) VALUES(?,?,?,?) ON CONFLICT(post_id,user_id,day) DO NOTHING").run(postId, viewerId, now().slice(0, 10), now());
  return { views: Number(db.prepare("SELECT COUNT(DISTINCT user_id) AS count FROM shared_social_views WHERE post_id=?").get(postId).count) };
}

function socialCommentView(row, viewerId, ownerId) {
  return { id: row.id, postId: row.post_id, parentId: row.parent_id || null, author: person(row.user_id, viewerId), body: row.deleted_at ? '' : row.body, deleted: !!row.deleted_at, createdAt: row.created_at, canEdit: row.user_id === viewerId && !row.deleted_at, likeCount: Number(db.prepare("SELECT COUNT(*) AS count FROM shared_social_comment_likes WHERE comment_id=?").get(row.id).count), liked: !!db.prepare("SELECT 1 FROM shared_social_comment_likes WHERE comment_id=? AND user_id=?").get(row.id, viewerId) };
}

export function editSocialComment(viewerId, postId, commentId, raw) {
  const post = activeSocialPost(viewerId, postId);
  const body = z.object({ body: z.string().trim().min(1).max(500) }).strict().parse(raw).body;
  assertSafeText(body, 'Comment');
  const result = db.prepare("UPDATE shared_social_comments SET body=? WHERE id=? AND post_id=? AND user_id=? AND deleted_at IS NULL").run(body, commentId, postId, viewerId);
  if (!result.changes) throw new HttpError(404, 'Comment not found.');
  return socialCommentView(db.prepare("SELECT * FROM shared_social_comments WHERE id=?").get(commentId), viewerId, post.author_id);
}

export function socialComments(viewerId, postId, query = {}) {
  const post = activeSocialPost(viewerId, postId), p = page(query);
  const comments = db.prepare("SELECT * FROM shared_social_comments WHERE post_id=? ORDER BY created_at ASC,id ASC LIMIT ? OFFSET ?").all(postId, p.limit + 1, p.offset);
  return { comments: comments.slice(0, p.limit).filter(row => activeAccount(row.user_id) && !blockedBetween(viewerId,row.user_id)).map(row => socialCommentView(row, viewerId, post.author_id)), nextOffset: comments.length > p.limit ? p.offset + p.limit : null };
}

export function addSocialComment(viewerId, postId, raw) {
  const post = activeSocialPost(viewerId, postId);
  assertTerms(viewerId);
  const input = z.object({ body: z.string().trim().min(1).max(500), parentId: z.string().min(1).max(140).optional() }).strict().parse(raw);
  assertSafeText(input.body, "Comment");
  let parent = null;
  if (input.parentId) {
    parent = db.prepare("SELECT * FROM shared_social_comments WHERE id=? AND post_id=? AND deleted_at IS NULL").get(input.parentId, postId);
    if (!parent || !activeAccount(parent.user_id) || blockedBetween(viewerId,parent.user_id)) throw new HttpError(404, "Comment not found.");
  }
  const key = id("socialcomment");
  db.prepare("INSERT INTO shared_social_comments(id,post_id,user_id,parent_id,body,created_at) VALUES(?,?,?,?,?,?)").run(key, postId, viewerId, parent?.id || null, input.body, now());
  if (post.author_id !== viewerId) notify(post.author_id, "social_comment", postId, viewerId, { postId });
  if (parent && parent.user_id !== viewerId && parent.user_id !== post.author_id) notify(parent.user_id, "social_reply", key, viewerId, { postId });
  return socialCommentView(db.prepare("SELECT * FROM shared_social_comments WHERE id=?").get(key), viewerId, post.author_id);
}

export function likeSocialComment(viewerId, postId, commentId, active = true) {
  activeSocialPost(viewerId, postId);
  const row = db.prepare("SELECT id,user_id FROM shared_social_comments WHERE id=? AND post_id=? AND deleted_at IS NULL").get(commentId, postId);
  if (!row || !activeAccount(row.user_id) || blockedBetween(viewerId,row.user_id)) throw new HttpError(404, "Comment not found.");
  if (active) db.prepare("INSERT INTO shared_social_comment_likes(comment_id,user_id,created_at) VALUES(?,?,?) ON CONFLICT(comment_id,user_id) DO NOTHING").run(commentId, viewerId, now());
  else db.prepare("DELETE FROM shared_social_comment_likes WHERE comment_id=? AND user_id=?").run(commentId, viewerId);
  return { liked: active };
}

export function createSocialPost(userId, raw) {
  assertTerms(userId);
  const input = z.object({ caption: z.string().trim().max(2000).default(""), hashtags: z.array(z.string().trim().regex(/^#[\w-]{1,50}$/)).max(30).default([]), mentions: z.array(z.string().min(1).max(140)).max(30).default([]), collaborators: z.array(z.string().min(1).max(140)).max(5).default([]), mediaIds: z.array(z.string().min(1).max(140)).max(10).default([]), publishAt: z.string().datetime({ offset: true }).optional(), clientRequestKey: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/).optional() }).strict().parse(raw);
  if (input.clientRequestKey) {
    const previous = db.prepare('SELECT * FROM shared_social_post_keys WHERE author_id=? AND request_key=?').get(userId, input.clientRequestKey);
    if (previous) {
      if (previous.request_json !== json(input)) throw new HttpError(409, 'This post request was already used for different content.');
      const row = db.prepare('SELECT * FROM shared_social_posts WHERE id=?').get(previous.post_id);
      const schedule = db.prepare('SELECT publish_at FROM shared_social_schedules WHERE post_id=?').get(previous.post_id);
      return { ...socialPostView(row, userId), publishAt: schedule?.publish_at || null, scheduled: !!schedule };
    }
  }
  if (input.publishAt && (Date.parse(input.publishAt) < Date.now() + 60000 || Date.parse(input.publishAt) > Date.now() + 365 * 86400000)) throw new HttpError(422, 'Choose a time at least one minute from now and within one year.');
  if (!input.caption && !input.mediaIds.length) throw new HttpError(422, "Add text or media to your social post.");
  assertSafeText(input.caption, "Post text");
  input.hashtags.forEach((tag) => assertSafeText(tag, "Hashtag"));
  const media = mediaRows(input.mediaIds, userId);
  if (media.length !== input.mediaIds.length) throw new HttpError(422, "Every selected post media file must belong to you.");
  const following = input.collaborators.filter((targetId) => targetId !== userId && follows(targetId, userId));
  if (following.length !== input.collaborators.length) throw new HttpError(403, "You can collaborate only with users who already follow you.");
  input.mentions.forEach((targetId) => { assertUser(targetId); assertUnblocked(userId, targetId); });
  const postId = id("socialpost");
  transaction(() => {
    db.prepare("INSERT INTO shared_social_posts(id,author_id,caption,hashtags_json,mentions_json,collaborators_json,media_ids_json,active,created_at) VALUES(?,?,?,?,?,?,?,?,?)").run(postId, userId, input.caption, json(input.hashtags), json(input.mentions), json(following), json(input.mediaIds), input.publishAt ? 0 : 1, input.publishAt || now());
    if (input.clientRequestKey) db.prepare('INSERT INTO shared_social_post_keys(author_id,request_key,request_json,post_id) VALUES(?,?,?,?)').run(userId, input.clientRequestKey, json(input), postId);
    if (input.publishAt) db.prepare("INSERT INTO shared_social_schedules(post_id,publish_at,created_at) VALUES(?,?,?)").run(postId, input.publishAt, now());
    else {
      for (const targetId of [...new Set(input.mentions)]) if (targetId !== userId) notify(targetId, "mention", postId, userId, { postId });
      for (const targetId of following) if (targetId !== userId) notify(targetId, "collaboration", postId, userId, { postId });
    }
  });
  return { ...socialPostView(db.prepare("SELECT * FROM shared_social_posts WHERE id=?").get(postId), userId), publishAt: input.publishAt || null, scheduled: !!input.publishAt };
}

export function scheduledSocialPosts(userId) {
  return db.prepare("SELECT p.*,s.publish_at FROM shared_social_schedules s JOIN shared_social_posts p ON p.id=s.post_id WHERE p.author_id=? ORDER BY s.publish_at ASC LIMIT 100").all(userId).map(row => ({ ...socialPostView(row, userId), publishAt: row.publish_at, scheduled: true }));
}
export function editScheduledSocialPost(userId, postId, raw) {
  assertTerms(userId);
  const input = z.object({ caption: z.string().trim().max(2000), hashtags: z.array(z.string().trim().regex(/^#[\w-]{1,50}$/)).max(30), mentions: z.array(z.string().min(1).max(140)).max(30), collaborators: z.array(z.string().min(1).max(140)).max(5), mediaIds: z.array(z.string().min(1).max(140)).max(10), publishAt: z.string().datetime({ offset: true }) }).strict().parse(raw);
  if (Date.parse(input.publishAt) < Date.now() + 60000 || Date.parse(input.publishAt) > Date.now() + 365 * 86400000) throw new HttpError(422, 'Choose a time at least one minute from now and within one year.');
  if (!input.caption && !input.mediaIds.length) throw new HttpError(422, 'Add text or media to your social post.');
  assertSafeText(input.caption, 'Post text');
  input.hashtags.forEach(tag => assertSafeText(tag, 'Hashtag'));
  if (mediaRows(input.mediaIds, userId).length !== input.mediaIds.length) throw new HttpError(422, 'Every selected post media file must belong to you.');
  if (input.collaborators.some(targetId => targetId === userId || !follows(targetId, userId))) throw new HttpError(403, 'Collaborators must already follow you.');
  input.mentions.forEach(targetId => { assertUser(targetId); assertUnblocked(userId, targetId); });
  return transaction(() => {
    const existing = db.prepare('SELECT p.id FROM shared_social_posts p JOIN shared_social_schedules s ON s.post_id=p.id WHERE p.id=? AND p.author_id=? AND p.active=0').get(postId, userId);
    if (!existing) throw new HttpError(404, 'Scheduled post not found.');
    db.prepare('UPDATE shared_social_posts SET caption=?,hashtags_json=?,mentions_json=?,collaborators_json=?,media_ids_json=?,created_at=? WHERE id=?').run(input.caption, json(input.hashtags), json(input.mentions), json(input.collaborators), json(input.mediaIds), input.publishAt, postId);
    db.prepare('UPDATE shared_social_schedules SET publish_at=? WHERE post_id=?').run(input.publishAt, postId);
    return { ...socialPostView(db.prepare('SELECT * FROM shared_social_posts WHERE id=?').get(postId), userId), publishAt: input.publishAt, scheduled: true };
  });
}
export function cancelScheduledSocialPost(userId, postId) {
  return transaction(() => {
    const row = db.prepare("SELECT p.id FROM shared_social_posts p JOIN shared_social_schedules s ON s.post_id=p.id WHERE p.id=? AND p.author_id=?").get(postId, userId);
    if (!row) throw new HttpError(404, 'Scheduled post not found.');
    db.prepare("DELETE FROM shared_social_schedules WHERE post_id=?").run(postId);
    db.prepare("DELETE FROM shared_social_posts WHERE id=? AND author_id=? AND active=0").run(postId, userId);
    return { canceled: true };
  });
}
export function publishDueSocialPosts() {
  const due = db.prepare("SELECT s.post_id,p.author_id,p.mentions_json,p.collaborators_json FROM shared_social_schedules s JOIN shared_social_posts p ON p.id=s.post_id WHERE s.publish_at<=? ORDER BY s.publish_at LIMIT 100").all(now());
  for (const row of due) try { transaction(() => {
    lockUsers([row.author_id]);
    if (!db.prepare("SELECT 1 FROM users WHERE id=? AND is_active=1").get(row.author_id) || !db.prepare("SELECT 1 FROM shared_social_schedules WHERE post_id=? AND publish_at<=?").get(row.post_id,now())) return;
    const changed = db.prepare("UPDATE shared_social_posts SET active=1 WHERE id=? AND active=0").run(row.post_id).changes;
    db.prepare("DELETE FROM shared_social_schedules WHERE post_id=?").run(row.post_id);
    if (!changed) return;
    for (const targetId of [...new Set(parse(row.mentions_json, []))]) if (targetId !== row.author_id) notify(targetId, 'mention', row.post_id, row.author_id, { postId: row.post_id });
    for (const targetId of [...new Set(parse(row.collaborators_json, []))]) if (targetId !== row.author_id) notify(targetId, 'collaboration', row.post_id, row.author_id, { postId: row.post_id });
  }); } catch (error) { logOperationalError("scheduled-social-post-failed", error); }
  return due.length;
}

export function repostSocialPost(userId, postId, raw = {}) {
  assertTerms(userId);
  const original = activeSocialPost(userId, postId);
  const quoteText = z.object({ quoteText: z.string().trim().max(2000).default('') }).strict().parse(raw).quoteText;
  assertSafeText(quoteText, 'Quote');
  const repostId = id('socialpost');
  db.prepare("INSERT INTO shared_social_posts(id,author_id,caption,hashtags_json,mentions_json,collaborators_json,media_ids_json,active,created_at,reposted_from_id,quote_text) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(repostId, userId, original.caption, original.hashtags_json, '[]', '[]', original.media_ids_json, 1, now(), original.id, quoteText);
  if (original.author_id !== userId) notify(original.author_id, 'social_repost', original.id, userId, { postId: repostId });
  return socialPostView(db.prepare('SELECT * FROM shared_social_posts WHERE id=?').get(repostId), userId);
}

export function socialFeed(viewerId, query = {}) {
  const p = page(query), visible = [];
  const filter = ["all", "following", "popular", "recent", "hashtags"].includes(String(query.filter || "all")) ? String(query.filter || "all") : "all";
  const needle = String(query.q || "").trim().replace(/^[#@]/, "").toLowerCase();
  const matchingPeople = needle ? new Set(db.prepare("SELECT u.id FROM users u LEFT JOIN account_profiles a ON a.user_id=u.id WHERE u.is_active=1 AND (LOWER(u.name) LIKE ? OR LOWER(a.display_name) LIKE ? OR LOWER(a.username) LIKE ?)").all(...Array(3).fill(`%${needle}%`)).map(row => row.id)) : null;
  let offset = p.offset, exhausted = false;
  while (visible.length < p.limit && !exhausted) {
    const batch = db.prepare("SELECT p.* FROM shared_social_posts p JOIN users u ON u.id=p.author_id WHERE p.active=1 AND u.is_active=1 ORDER BY p.created_at DESC,p.id DESC LIMIT 100 OFFSET ?").all(offset);
    exhausted = batch.length < 100;
    for (const row of batch) {
      offset++;
    const profileId = String(query.userId || '');
    const profileCollaborators = parse(row.collaborators_json, []);
      if (profileId && row.author_id !== profileId && !profileCollaborators.includes(profileId)) continue;
      if (!profileId && filter === "following" && !follows(viewerId, row.author_id) && !follows(row.author_id, viewerId) && !profileCollaborators.some(id => follows(viewerId, id) || follows(id, viewerId))) continue;
      if (!profileId && filter === "hashtags" && !parse(row.hashtags_json, []).length) continue;
      if (row.reposted_from_id && !db.prepare("SELECT 1 FROM shared_social_posts p JOIN users u ON u.id=p.author_id WHERE p.id=? AND p.active=1 AND u.is_active=1").get(row.reposted_from_id)) continue;
      if (needle && !`${row.caption} ${row.quote_text || ''} ${row.hashtags_json}`.toLowerCase().includes(needle) && !matchingPeople.has(row.author_id) && !parse(row.mentions_json, []).some(id => matchingPeople.has(id)) && !parse(row.collaborators_json, []).some(id => matchingPeople.has(id))) continue;
      if (socialVisible(viewerId,row)) visible.push(row);
      if (visible.length >= p.limit) break;
    }
  }
  if (filter === "recent" || query.userId) visible.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id.localeCompare(a.id));
  else visible.sort((a, b) => {
    const score = (row) => {
      const collaborators = parse(row.collaborators_json, []);
      const people = [row.author_id, ...collaborators];
      const relationship = people.reduce((total, targetId) => total + (follows(viewerId, targetId) || follows(targetId, viewerId) ? 4 : 0), 0);
      const count = (table, column = 'post_id') => Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column}=?`).get(row.id).count);
      const likes = Math.min(100, count('shared_social_likes'));
      const comments = Math.min(100, Number(db.prepare('SELECT COUNT(*) AS count FROM shared_social_comments WHERE post_id=? AND deleted_at IS NULL').get(row.id).count));
      const saves = Math.min(100, count('shared_social_saved'));
      const views = Math.min(500, Number(db.prepare('SELECT COUNT(DISTINCT user_id) AS count FROM shared_social_views WHERE post_id=?').get(row.id).count));
      const reposts = Math.min(50, Number(db.prepare('SELECT COUNT(*) AS count FROM shared_social_posts WHERE reposted_from_id=? AND active=1').get(row.id).count));
      const hasRecentStory = !!db.prepare('SELECT 1 FROM shared_stories WHERE owner_id=? AND active=1 AND expires_at>? LIMIT 1').get(row.author_id, now());
      const ageHours = Math.max(0, (Date.now() - Date.parse(row.created_at)) / 36e5);
      return likes * 3 + comments * 4 + saves * 3 + reposts * 5 + Math.min(10, views / 20) + (filter === "popular" ? 0 : relationship) + (filter === "popular" ? 0 : hasRecentStory ? 2 : 0) - Math.min(720, ageHours) * 0.15;
    };
    return score(b) - score(a);
  });
  return { posts: visible.map((row) => socialPostView(row, viewerId)), nextOffset: exhausted && visible.length < p.limit ? null : offset };
}

export function likeSocialPost(userId, postId, active = true) {
  activeSocialPost(userId, postId);
  if (active) db.prepare("INSERT INTO shared_social_likes(post_id,user_id,created_at) VALUES(?,?,?) ON CONFLICT(post_id,user_id) DO NOTHING").run(postId, userId, now());
  else db.prepare("DELETE FROM shared_social_likes WHERE post_id=? AND user_id=?").run(postId, userId);
  return { liked: active };
}

export function saveSocialPost(userId, postId, active = true) {
  activeSocialPost(userId, postId);
  if (active) db.prepare('INSERT INTO shared_social_saved(post_id,user_id,created_at) VALUES(?,?,?) ON CONFLICT(post_id,user_id) DO NOTHING').run(postId,userId,now());
  else db.prepare('DELETE FROM shared_social_saved WHERE post_id=? AND user_id=?').run(postId,userId);
  return { saved: active };
}

export function savedSocialPosts(userId, query = {}) {
  const p = page(query);
  const rows = db.prepare('SELECT s.* FROM shared_social_saved x JOIN shared_social_posts s ON s.id=x.post_id WHERE x.user_id=? AND s.active=1 ORDER BY x.created_at DESC LIMIT ? OFFSET ?').all(userId,p.limit,p.offset);
  return { posts: rows.filter(row => socialVisible(userId,row)).map(row => socialPostView(row,userId)), nextOffset: rows.length === p.limit ? p.offset+p.limit : null };
}

export function deleteSocialPost(userId, postId) {
  const result = db.prepare("UPDATE shared_social_posts SET active=0 WHERE id=? AND author_id=?").run(postId, userId);
  if (!result.changes) throw new HttpError(404, "Post not found.");
  return { active: false };
}

export async function cleanupExpiredStories() {
  const expired = db.prepare("SELECT id,media_id FROM shared_stories WHERE expires_at<=?").all(now());
  for (const row of expired) {
    db.prepare("UPDATE shared_stories SET active=0 WHERE id=?").run(row.id);
    db.prepare("DELETE FROM shared_story_likes WHERE story_id=?").run(row.id);
    db.prepare("DELETE FROM shared_story_views WHERE story_id=?").run(row.id);
  }
  // New messages contain no stored image bytes. Scrub historical data URLs in
  // bounded batches; the authenticated read path already redacts every one.
  const messages = db.prepare("SELECT id,context_snapshot FROM messages WHERE context_type='story' AND context_snapshot LIKE '%data:image/%' LIMIT 200").all();
  for (const message of messages) {
    const context = parse(message.context_snapshot,{});
    db.prepare("UPDATE messages SET context_snapshot=? WHERE id=?").run(json({...context,caption:'',previewDataUrl:null}),message.id);
  }
  const orphanIds=db.prepare("SELECT m.id FROM shared_media m WHERE m.access_scope='story' AND (m.scan_status='clean' OR m.private_path<>'') AND m.created_at<=? AND NOT EXISTS (SELECT 1 FROM shared_stories s WHERE s.media_id=m.id) LIMIT 50").all(new Date(Date.now()-86400000).toISOString()).map(row=>row.id);
  for (const mediaId of new Set([...expired.map(row => row.media_id),...orphanIds])) {
    if (db.prepare("SELECT 1 FROM shared_stories WHERE media_id=? AND expires_at>? LIMIT 1").get(mediaId, now())) continue;
    const media = db.prepare("SELECT * FROM shared_media WHERE id=?").get(mediaId);
    // Legacy CDN assets may also be used by a listing or external link. Keep
    // them until the reference inventory has been reviewed.
    if (media?.access_scope === 'story') {
      const retired=transaction(()=>{
        db.prepare('UPDATE shared_media SET bytes=bytes WHERE id=?').run(mediaId);
        if(db.prepare("SELECT 1 FROM shared_stories WHERE media_id=? AND expires_at>? LIMIT 1").get(mediaId,now()))return false;
        db.prepare("UPDATE shared_media SET scan_status='expired' WHERE id=?").run(mediaId);
        db.prepare("DELETE FROM shared_media_payloads WHERE media_id=?").run(mediaId);
        return true;
      });
      if(!retired)continue;
      try {
        const file=await localMediaFile(media);
        if(file)await fs.rm(file,{force:true});
      } catch(error) { logOperationalError("story-media-cleanup-failed", error);continue; }
      db.prepare("UPDATE shared_media SET private_path='',public_url='' WHERE id=?").run(mediaId);
    }
    let removed;
    do {
      removed = db.prepare("DELETE FROM shared_stories WHERE media_id=? AND expires_at<=? AND NOT EXISTS (SELECT 1 FROM shared_stories child WHERE child.reshared_from_id=shared_stories.id)").run(mediaId, now()).changes;
    } while (removed);
  }
}
