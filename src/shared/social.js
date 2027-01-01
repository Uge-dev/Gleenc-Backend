import { deliveryDestination, deliveryMatcher, deliveryPage, productDeliveryRestriction, restrictionAllows } from './delivery-coverage.js';
import { affiliateBps, referralTerms, MAX_MARKUP_BPS } from './commission-policy.js';
import { assertListingTier } from './verification.js';
import { env } from '../config/env.js';
import { z } from "zod";
import { db, transaction } from "../db/database.js";
import { HttpError } from "../lib/http-error.js";
import {
  id,
  now,
  json,
  parse,
  hash,
  identifier,
  assertUser,
  assertTerms,
  assertUnblocked,
  lockUsers,
  notify,
  audit,
  page,
} from "./core.js";
import { productRow, publicProduct } from "./catalogue.js";
import { quoteSelection, publicQuote } from "./checkout.js";
import { directConversation, sendChat } from "./chat.js";
import { activeAccount, blockedBetween, storyVisible, socialVisible } from "./community-visibility.js";
import { productInteraction } from "../services/interaction.service.js";
export function person(userId,viewerId="") {
  const u = assertUser(userId),
    a = db
      .prepare("SELECT * FROM account_profiles WHERE user_id=?")
      .get(userId),
    p = db
      .prepare("SELECT data_json FROM shared_profiles WHERE user_id=?")
      .get(userId);
  const followed = !!(viewerId && db.prepare("SELECT 1 FROM shared_follows WHERE user_id=? AND target_id=?").get(viewerId,userId));
  const visibleStories = db.prepare('SELECT * FROM shared_stories WHERE owner_id=? AND active=1 AND expires_at>?').all(userId,now()).filter(row=>storyVisible(viewerId,row));
  const hasStory = visibleStories.length > 0;
  const hasUnseenStory = viewerId !== userId && visibleStories.some(story => !db.prepare('SELECT 1 FROM shared_story_views WHERE story_id=? AND user_id=?').get(story.id, viewerId));
  return {
    id: u.id,
    followed,
    hasStory,
    hasUnseenStory,
    name: a?.display_name || u.name,
    username: a?.username || "",
    avatarUrl: u.avatar_url || null,
    bio: a?.bio || "",
    coverUrl: parse(p?.data_json).coverUrl || null,
    website: parse(p?.data_json).website || "",
  };
}
export function followPerson(userId, targetId, follow = true) {
  assertUser(targetId);
  assertUnblocked(userId, targetId);
  if (userId === targetId)
    throw new HttpError(422, "You cannot follow yourself.");
  if (follow) {
    const result = db
      .prepare(
        "INSERT INTO shared_follows(user_id,target_id,created_at) VALUES(?,?,?) ON CONFLICT(user_id,target_id) DO NOTHING",
      )
      .run(userId, targetId, now());
    if (result.changes) notify(targetId, "follow", userId, userId, {});
  } else
    db.prepare(
      "DELETE FROM shared_follows WHERE user_id=? AND target_id=?",
    ).run(userId, targetId);
  return { following: follow };
}
export function connections(viewerId, userId, query = {}) {
  assertUser(userId);
  if (viewerId) assertUnblocked(viewerId, userId);
  const p = page(query),
    mode = ["following", "followers", "contacts", "hidden", "close_friends"].includes(query.mode || query.kind) ? (query.mode || query.kind) : "followers";
  if (["contacts", "hidden", "close_friends"].includes(mode) && viewerId !== userId) throw new HttpError(403, "Only you can view this list.");
  const privacy = ["hidden", "close_friends"].includes(mode) ? db.prepare("SELECT close_friends_json,hidden_users_json FROM shared_story_privacy WHERE user_id=?").get(userId) : null;
  let ids =
    mode === "hidden" || mode === "close_friends"
      ? (parse(mode === "hidden" ? privacy?.hidden_users_json : privacy?.close_friends_json, []) || []).map(id => ({ id }))
      : mode === "contacts"
      ? db.prepare("SELECT a.contact_id AS id FROM shared_contacts a JOIN shared_contacts b ON b.owner_id=a.contact_id AND b.contact_id=a.owner_id JOIN users v ON v.id=a.owner_id JOIN users t ON t.id=a.contact_id WHERE a.owner_id=? AND v.phone_verified=1 AND t.phone_verified=1").all(userId)
      : mode === "following"
      ? db
          .prepare(
            "SELECT target_id AS id FROM shared_follows WHERE user_id=? UNION SELECT s.owner_id AS id FROM store_follows f JOIN stores s ON s.id=f.store_id WHERE f.user_id=?",
          )
          .all(userId, userId)
      : db
          .prepare(
            "SELECT user_id AS id FROM shared_follows WHERE target_id=? UNION SELECT f.user_id AS id FROM store_follows f JOIN stores s ON s.id=f.store_id WHERE s.owner_id=?",
          )
          .all(userId, userId);
  const people = ids
    .map((r) => {
      try {
        if (viewerId) assertUnblocked(viewerId, r.id);
        return person(r.id);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .filter(
      (u) =>
        !query.search ||
        [u.name, u.username]
          .join(" ")
          .toLowerCase()
          .includes(String(query.search).slice(0, 100).toLowerCase()),
    );
  return {
    total: people.length,
    people: people.slice(p.offset, p.offset + p.limit),
  };
}
export function feed(viewerId, query = {}) {
  const destination=deliveryDestination(query), matches=destination ? deliveryMatcher(destination) : null;
  const p=page(query),conditions=['p.active=1','u.is_active=1','seller.is_active=1',"s.status='active'","((x.state IS NOT NULL AND x.state='published') OR (x.state IS NULL AND pr.status IN ('active','out_of_stock')))",`(x.data_json IS NULL OR x.data_json NOT LIKE '%"kind":"digital"%')`],values=[];
  if(query.userId){conditions.push('p.author_id=?');values.push(String(query.userId));}
  if (query.category) {
    const category=z.string().trim().min(1).max(100).parse(query.category);
    const alias=z.string().trim().max(100).default('').parse(query.categoryAlias);
    conditions.push('(lower(pr.category)=lower(?) OR lower(pr.category)=lower(?))'); values.push(category,alias||category);
  }
  if (query.productQuery) {
    const term=z.string().trim().min(1).max(100).parse(query.productQuery);
    const pattern='%'+term+'%';
    conditions.push('(lower(pr.name) LIKE lower(?) OR lower(pr.category) LIKE lower(?) OR lower(p.caption) LIKE lower(?))'); values.push(pattern,pattern,pattern);
  }
  if(query.mode==='following'){
    if(!viewerId)return {posts:[],nextOffset:null,deliveryFilterApplied:!!destination};
    conditions.push('EXISTS(SELECT 1 FROM shared_follows f WHERE (f.user_id=? AND f.target_id=p.author_id) OR (f.user_id=p.author_id AND f.target_id=?))');values.push(viewerId,viewerId);
  }
  if(query.mode==='vendors')conditions.push('p.original_id IS NULL');
  if(viewerId){conditions.push('NOT EXISTS(SELECT 1 FROM shared_blocks b WHERE (b.user_id=? AND b.target_id IN (p.author_id,s.owner_id)) OR (b.target_id=? AND b.user_id IN (p.author_id,s.owner_id)))');values.push(viewerId,viewerId);}
  const postgres = env.databaseProvider === 'postgres';
  const cap = (value, maximum) => `${postgres ? 'LEAST' : 'min'}(${value},${maximum})`;
  const age = postgres ? "EXTRACT(EPOCH FROM (NOW() - p.created_at::timestamptz))/3600" : "(julianday('now')-julianday(p.created_at))*24";
  const nonnegativeAge = `${postgres ? 'GREATEST' : 'max'}(0,${age})`;
  const storyExpiry = postgres ? 'st.expires_at::timestamptz>NOW()' : "st.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const storyBoost = `CASE WHEN EXISTS(SELECT 1 FROM shared_stories st WHERE st.owner_id=p.author_id AND st.active=1 AND ${storyExpiry}) THEN 2 ELSE 0 END`;
  const followBoost = viewerId ? 'CASE WHEN EXISTS(SELECT 1 FROM shared_follows f WHERE f.user_id=? AND f.target_id=p.author_id) THEN 6 ELSE 0 END' : '0';
  const hotScore = `(${cap('(SELECT COUNT(*) FROM product_likes l WHERE l.product_id=p.product_id)',100)}*3 + ${cap('(SELECT COUNT(*) FROM product_comments c WHERE c.product_id=p.product_id)',100)}*4 + ${cap('(SELECT COUNT(*) FROM shared_saved sv WHERE sv.product_id=p.product_id)',100)}*3 + ${cap("(SELECT COUNT(DISTINCT ev.user_id) FROM shared_post_events ev WHERE ev.post_id=p.id AND ev.kind='view')",500)}/20.0 + ${storyBoost} + ${followBoost} - ${cap(nonnegativeAge,720)}*0.15)`;
  const ordering=query.mode==='vendors'?'u.created_at DESC,p.created_at DESC,p.id DESC':query.mode==='hot'?`${hotScore} DESC,p.created_at DESC,p.id DESC`:'p.created_at DESC,p.id DESC';
  if (query.mode === 'hot' && viewerId) values.push(viewerId);
  const statement=db.prepare(`SELECT p.*,s.owner_id AS delivery_owner_id FROM shared_posts p JOIN users u ON u.id=p.author_id JOIN products pr ON pr.id=p.product_id JOIN stores s ON s.id=pr.store_id JOIN users seller ON seller.id=s.owner_id LEFT JOIN shared_products x ON x.product_id=pr.id WHERE ${conditions.join(' AND ')} ORDER BY ${ordering} LIMIT ? OFFSET ?`);
  const {rows,nextOffset}=deliveryPage((limit,offset)=>statement.all(...values,limit,offset),p,matches ? row=>matches(row.delivery_owner_id,row.product_id) : null);
  const posts = rows
    .map((row) => {
      try {
        if (viewerId) assertUnblocked(viewerId, row.author_id);
        const product = productRow(row.product_id, viewerId);
        const legacyVideo = row.id.startsWith("legacy-video:")
          ? db
              .prepare(
                "SELECT video_url FROM social_posts WHERE id=? AND status='active'",
              )
              .get(row.id.slice(13))
          : null;
        if (
          query.mode === "following" &&
          (!viewerId ||
            !db
              .prepare(
                "SELECT 1 FROM shared_follows WHERE (user_id=? AND target_id=?) OR (user_id=? AND target_id=?)",
              )
              .get(viewerId, row.author_id, row.author_id, viewerId))
        )
          return null;
        if (query.userId && row.author_id !== query.userId) return null;
        return {
          id: row.id,
          author: person(row.author_id,viewerId),
          originalOwner: person(product.owner_id),
          product: {
            ...publicProduct(product),
            ...(legacyVideo
              ? {
                  presentation: "video",
                  media: [{ kind: "video", url: legacyVideo.video_url }],
                }
              : {}),
          },
          caption: row.caption,
          originalPostId: row.original_id,
          ...referralTerms(product.details,row),
          createdAt: row.created_at,
          counts: {
            ...productInteraction(product.id, viewerId),
            viewCount: Number(db.prepare("SELECT COUNT(DISTINCT user_id) AS count FROM shared_post_events WHERE post_id=? AND kind='view'").get(row.id).count),
            saveCount: Number(db.prepare("SELECT COUNT(*) AS count FROM shared_saved WHERE product_id=?").get(product.id).count),
            viewerSaved: !!(viewerId && db.prepare("SELECT 1 FROM shared_saved WHERE product_id=? AND user_id=?").get(product.id, viewerId)),
            reshared:viewerId?!!db.prepare("SELECT 1 FROM shared_posts WHERE product_id=? AND author_id=? AND original_id IS NOT NULL AND active=1 LIMIT 1").get(product.id,viewerId):false,
            reshareCount: Number(
              db
                .prepare(
                  "SELECT COUNT(*) AS count FROM shared_posts WHERE product_id=? AND original_id IS NOT NULL AND active=1",
                )
                .get(product.id).count,
            ),
          },
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return {
    posts,
    nextOffset,
    deliveryFilterApplied: !!destination,
  };
}
export function reshare(userId, postId, body) {
  assertTerms(userId);
  const data = z
    .object({
      markupPercent: z.number().min(0).max(MAX_MARKUP_BPS/100),
      caption: z.string().trim().max(2000).default(""),
    })
    .strict()
    .parse(body);
  return transaction(() => {
    lockUsers([userId]);
    const original = db
      .prepare("SELECT * FROM shared_posts WHERE id=? AND active=1")
      .get(postId);
    if (!original) throw new HttpError(404, "Post not found.");
    const p = productRow(original.product_id, userId);
    if (original.original_id != null || original.author_id !== p.owner_id)
      throw new HttpError(422, "Reshare directly from the seller’s original product post.");
    if (p.owner_id === userId || !p.details.reshareEnabled)
      throw new HttpError(
        422,
        "This product cannot be reshared for commission.",
      );
    const affiliateRate=affiliateBps(p.details);
    if (affiliateRate && data.markupPercent !== 0) throw new HttpError(422,"This seller funds the commission; buyers must not pay extra.");
    assertListingTier(p.owner_id,Math.ceil(p.details.priceKobo*(1+data.markupPercent/100)));
    const originalId = original.id;
    const old = db
      .prepare(
        "SELECT id FROM shared_posts WHERE author_id=? AND original_id=? AND markup_bps=? AND active=1",
      )
      .get(userId, originalId, Math.round(data.markupPercent * 100));
    if (old) return { id: old.id };
    const key = id("post");
    db.prepare(
      "INSERT INTO shared_posts(id,product_id,author_id,original_id,markup_bps,caption,created_at) VALUES(?,?,?,?,?,?,?)",
    ).run(
      key,
      p.id,
      userId,
      originalId,
      Math.round(data.markupPercent * 100),
      data.caption || p.name,
      now(),
    );
    notify(p.owner_id, "reshare", key, userId, { productId: p.id });
    return {
      id: key,
      productId: p.id,
      ownerId: p.owner_id,
      markupPercent: data.markupPercent,
      ...referralTerms(p.details,{original_id:originalId,markup_bps:Math.round(data.markupPercent*100)}),
      path: "/products/" + p.id + "?post=" + key,
    };
  });
}
export function trackPost(userId, postId, kind) {
  z.enum(["view", "open", "share"]).parse(kind);
  const post = db
    .prepare("SELECT * FROM shared_posts WHERE id=? AND active=1")
    .get(postId);
  if (!post) throw new HttpError(404, "Post not found.");
  assertUnblocked(userId, post.author_id);
  if (kind !== 'view' || !db.prepare("SELECT 1 FROM shared_post_events WHERE post_id=? AND user_id=? AND kind='view' LIMIT 1").get(postId, userId)) db.prepare(
    "INSERT INTO shared_post_events(post_id,user_id,kind,day,created_at) VALUES(?,?,?,?,?) ON CONFLICT(post_id,user_id,kind,day) DO NOTHING",
  ).run(postId, userId, kind, now().slice(0, 10), now());
  return { recorded: true };
}
export function makeOffer(userId, raw) {
  return transaction(() => {
    assertTerms(userId);
    const { discountPercent, deliveryRequest, ...selection } = z
      .object({ discountPercent: z.number().min(0).max(20), deliveryRequest: z.object({ country: z.string().trim().min(2).max(80), state: z.string().trim().max(100).default(''), city: z.string().trim().max(100).default('') }).optional() })
      .passthrough()
      .parse(raw);
    if (selection.offerId)
      throw new HttpError(
        422,
        "Request a new offer without an existing offer ID.",
      );
    const q = quoteSelection(userId, selection);
    if(discountPercent>100-(q.product.minimumOfferPercent||80))throw new HttpError(422,"This seller has a stricter offer limit.");
    if (!q.product.offersEnabled)
      throw new HttpError(422, "This seller is not accepting offers.");
    const key = id("offer");
    db.prepare(
      "INSERT INTO shared_offers(id,buyer_id,seller_id,product_id,input_json,quoted_json,discount_bps,product_version,status,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      key,
      userId,
      q.ownerId,
      q.productId,
      json(q.input),
      json({ ...publicQuote(q), ...(deliveryRequest ? { deliveryRequest } : {}) }),
      Math.round(discountPercent * 100),
      q.productVersion,
      "pending",
      new Date(Date.now() + 24 * 3600000).toISOString(),
      now(),
    );
    notify(q.ownerId, "offer", key, userId, {
      productId: q.productId,
      discountPercent,
      ...(deliveryRequest ? { deliveryRequest } : {}),
    });
    const conversation = directConversation(userId, q.ownerId);
    sendChat(userId, conversation.id, { offerId: key }, "offer-" + key);
    return {
      id: key,
      status: "pending",
      quote: publicQuote(q),
      discountPercent,
      ...(deliveryRequest ? { deliveryRequest } : {}),
    };
  });
}
export function answerOffer(userId, key, raw) {
  const data = z
    .object({ decision: z.enum(["accept", "reject"]), deliveryFeeKobo: z.number().int().min(0).max(100000000).optional() })
    .strict()
    .parse(raw);
  return transaction(() => {
    lockUsers([userId]);
    const o = db
      .prepare("SELECT * FROM shared_offers WHERE id=? AND seller_id=?")
      .get(key, userId);
    if (!o) throw new HttpError(404, "Offer not found.");
    if (o.status !== "pending" || o.expires_at <= now())
      throw new HttpError(409, "This offer is no longer pending.");
    const current = productRow(o.product_id, userId, true);
    if (current.version !== o.product_version)
      throw new HttpError(409, "The product changed. Ask for a new offer.");
    const deliveryRequest = parse(o.quoted_json).deliveryRequest;
    if (data.decision === 'accept' && deliveryRequest && data.deliveryFeeKobo === undefined)
      throw new HttpError(422, 'Confirm the delivery fee for the requested location.');
    assertUnblocked(userId, o.buyer_id);
    if(data.decision==='accept' && deliveryRequest && !restrictionAllows(productDeliveryRestriction(o.product_id),deliveryRequest))throw new HttpError(422,'Update the product delivery areas before approving this request.');
    if (data.decision === 'accept' && deliveryRequest) db.prepare('INSERT INTO shared_product_delivery_areas(product_id,country,state,city,delivery_fee_kobo,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(product_id,country,state,city) DO UPDATE SET delivery_fee_kobo=excluded.delivery_fee_kobo').run(o.product_id, deliveryRequest.country, deliveryRequest.state, deliveryRequest.city, data.deliveryFeeKobo, now());
    db.prepare("UPDATE shared_offers SET status=? WHERE id=? AND status=?").run(
      data.decision === "accept" ? "accepted" : "rejected",
      o.id,
      "pending",
    );
    notify(o.buyer_id, "offer-answer", o.id, userId, {
      accepted: data.decision === "accept",
      productId: o.product_id,
    });
    const conversation = directConversation(userId, o.buyer_id);
    sendChat(userId, conversation.id, { offerId: o.id }, "answer-" + o.id);
    return {
      id: o.id,
      status: data.decision === "accept" ? "accepted" : "rejected",
    };
  });
}
export function report(userId, body) {
  assertUser(userId);
  const data = z.object({
    kind: z.enum(['product','post','account','comment','review','message','story']),
    targetId: identifier,
    reason: z.enum(['spam','fraud','harassment','unsafe','copyright','other','child_safety','sexual_content','hate','violence']),
    details: z.string().trim().max(2000).default(''),
  }).strict().parse(body);
  return transaction(() => {
    lockUsers([userId]);
    // Retrying a previous report does not duplicate or reopen it. A newly
    // disclosed child-safety concern can escalate a previous ordinary report.
    const old = db.prepare('SELECT * FROM shared_reports WHERE user_id=? AND kind=? AND target_id=?').get(userId,data.kind,data.targetId);
    if (old && (data.reason !== 'child_safety' || old.reason === 'child_safety')) return {id:old.id,status:old.status};
    const visibleAuthor = uid => activeAccount(uid) && !blockedBetween(userId,uid);
    let owner;
    switch (data.kind) {
      case 'account': owner = assertUser(data.targetId).id; break;
      case 'product': owner = productRow(data.targetId,userId).owner_id; break;
      case 'story': {
        const row = db.prepare('SELECT * FROM shared_stories WHERE id=?').get(data.targetId);
        if (storyVisible(userId,row)) owner=row.owner_id;
        break;
      }
      case 'post': {
        const social = db.prepare('SELECT * FROM shared_social_posts WHERE id=?').get(data.targetId);
        const product = db.prepare('SELECT * FROM shared_posts WHERE id=? AND active=1').get(data.targetId);
        if (social && !product && socialVisible(userId,social)) owner=social.author_id;
        if (product && !social && visibleAuthor(product.author_id)) { productRow(product.product_id,userId); owner=product.author_id; }
        break;
      }
      case 'comment': {
        const social = db.prepare('SELECT * FROM shared_social_comments WHERE id=? AND deleted_at IS NULL').get(data.targetId);
        const product = db.prepare('SELECT * FROM product_comments WHERE id=? AND is_deleted=0').get(data.targetId);
        if (social && !product && visibleAuthor(social.user_id) && socialVisible(userId,db.prepare('SELECT * FROM shared_social_posts WHERE id=?').get(social.post_id))) owner=social.user_id;
        if (product && !social && visibleAuthor(product.user_id)) { productRow(product.product_id,userId); owner=product.user_id; }
        break;
      }
      case 'review': {
        const row=db.prepare('SELECT * FROM shared_reviews WHERE id=? AND deleted_at IS NULL').get(data.targetId);
        if (row && visibleAuthor(row.user_id)) { productRow(row.product_id,userId); owner=row.user_id; }
        break;
      }
      case 'message': {
        const row=db.prepare('SELECT m.sender_id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=? AND (c.buyer_id=? OR c.seller_id=?)').get(data.targetId,userId,userId);
        owner=row?.sender_id;
        break;
      }
    }
    if (!owner && !old) throw new HttpError(404,'Content not found.');
    if (owner === userId) throw new HttpError(422,'Choose another account or content to report.');
    const recent=Number(db.prepare('SELECT COUNT(*) AS n FROM shared_reports WHERE user_id=? AND created_at>?').get(userId,new Date(Date.now()-3600000).toISOString()).n);
    if (recent>=60 && data.reason!=='child_safety') throw new HttpError(429,'Too many reports. Please try again later.');
    const key=old?.id || id('report');
    if(old) db.prepare("UPDATE shared_reports SET reason=?,details=?,status='pending',resolution='',created_at=? WHERE id=?").run(data.reason,data.details,now(),key);
    else db.prepare('INSERT INTO shared_reports(id,user_id,kind,target_id,reason,details,created_at) VALUES(?,?,?,?,?,?,?)').run(key,userId,data.kind,data.targetId,data.reason,data.details,now());
    return {id:key,status:'pending'};
  });
}
const legacyNotificationExclusion = `NOT EXISTS(SELECT 1 FROM shared_notifications s WHERE s.user_id=n.user_id AND n.action_path='/products/' || s.target_id AND ((n.type='like' AND s.kind='like') OR (n.type='product' AND s.kind='comment')))`;
export function notificationFeed(userId, query = {}) {
  const p = page(query),
    unread = query.filter === "unread";
  const rows = db
    .prepare(
      `SELECT * FROM (SELECT id,kind,target_id,actors_json,data_json,read_at,created_at,updated_at,'' AS title,'' AS body,'' AS action_path,'shared' AS source FROM shared_notifications WHERE user_id=? ${unread ? "AND read_at IS NULL" : ""} UNION ALL SELECT n.id,n.type AS kind,'' AS target_id,'[]' AS actors_json,n.metadata_json AS data_json,CASE WHEN n.is_read=1 THEN COALESCE(n.read_at,n.created_at) ELSE NULL END AS read_at,n.created_at,n.created_at AS updated_at,n.title,n.body,n.action_path,'legacy' AS source FROM notifications n WHERE n.user_id=? AND ${legacyNotificationExclusion} ${unread ? "AND n.is_read=0" : ""}) AS activity ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
    )
    .all(userId, userId, p.limit, p.offset);
  return {
    notifications: rows.map((r) => {
      let count = null,
        commentCount = null,
        actors = parse(r.actors_json, []);
      if (r.kind === "like" && r.target_id) {
        count = Number(
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM product_likes WHERE product_id=?",
            )
            .get(r.target_id).count,
        );
        actors = actors.filter((a) =>
          db
            .prepare(
              "SELECT 1 FROM product_likes WHERE product_id=? AND user_id=?",
            )
            .get(r.target_id, a),
        );
      }
      if (r.kind === "comment") {
        const counts = db
          .prepare(
            "SELECT COUNT(*) AS count,COUNT(DISTINCT user_id) AS people FROM product_comments WHERE product_id=? AND is_deleted=0",
          )
          .get(r.target_id);
        count = Number(counts.people);
        commentCount = Number(counts.count);
      }
      const people = actors
        .map((a) => {
          try {
            return person(a);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
      return {
        id: r.id,
        kind: r.kind,
        targetId: r.target_id,
        source: r.source,
        actors: people,
        count,
        commentCount,
        othersCount: count === null ? null : Math.max(0, count - people.length),
        data: parse(r.data_json),
        ...(r.source === "shared" ? {title:parse(r.data_json).title || undefined,body:parse(r.data_json).body || undefined} : {}),
        ...(r.source === "legacy"
          ? { title: r.title, body: r.body, actionPath: r.action_path }
          : {}),
        unread: !r.read_at,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    }),
    unreadCount: activityCounts(userId).notificationCount,
  };
}
export function activityCounts(userId) {
  const row = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM shared_notifications WHERE user_id=? AND read_at IS NULL)+(SELECT COUNT(*) FROM notifications n WHERE n.user_id=? AND n.is_read=0 AND ${legacyNotificationExclusion}) AS notifications,(SELECT COUNT(*) FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE (c.buyer_id=? OR c.seller_id=?) AND m.sender_id<>? AND m.is_read=0 AND NOT EXISTS(SELECT 1 FROM shared_message_hidden h WHERE h.message_id=m.id AND h.user_id=?)) AS messages`,
    )
    .get(userId, userId, userId, userId, userId, userId);
  return {
    notificationCount: Number(row.notifications),
    messageCount: Number(row.messages),
  };
}
export function reshareAnalytics(userId) {
  const posts = db
    .prepare(
      "SELECT * FROM shared_posts WHERE author_id=? AND original_id IS NOT NULL",
    )
    .all(userId);
  return {
    products: posts.map((p) => ({
      postId: p.id,
      productId: p.product_id,
       ...referralTerms(parse(db.prepare('SELECT data_json FROM shared_products WHERE product_id=?').get(p.product_id)?.data_json),p),
      events: db
        .prepare(
          "SELECT kind,COUNT(*) AS count FROM shared_post_events WHERE post_id=? GROUP BY kind",
        )
        .all(p.id),
      sales: db
        .prepare(
          "SELECT COUNT(*) AS count FROM shared_order_lines WHERE promoter_id=? AND product_id=?",
        )
        .get(userId, p.product_id).count,
    })),
    ledger: db
      .prepare(
        "SELECT * FROM shared_ledger WHERE user_id=? AND event_key LIKE 'commission:%' ORDER BY created_at DESC LIMIT 100",
      )
      .all(userId),
  };
}
