import { disputePreparationEvidence } from './delivery-evidence.js';
import { z } from 'zod';
import { db, transaction } from '../db/database.js';
import { HttpError } from '../lib/http-error.js';
import { assertAdmin, audit, now, page, parse } from './core.js';
import { adminReviewProduct } from '../services/moderation.service.js';
import { reviewSharedProduct } from './catalogue.js';
import { resolveIssue } from './orders.js';

const kinds = ['reports','disputes','listings'];
export function operationsOrigin() {
  try {
    const u=new URL(process.env.ADMIN_OPERATIONS_ORIGIN || process.env.RENDER_EXTERNAL_URL || '');
    if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
    if (u.protocol==='https:' || (process.env.NODE_ENV!=='production' && u.protocol==='http:' && ['localhost','127.0.0.1'].includes(u.hostname))) return u.origin;
  } catch {}
  return null;
}
export function assertOperationsOrigin(origin) {
  const expected=operationsOrigin();
  if (!expected || origin!==expected) throw new HttpError(403,'Use the secure GleencIt staff console to submit decisions.');
}
const note = z.string().trim().min(5).max(2000);
const reportActions = z.object({note,hide:z.boolean().default(false)}).strict();
const listingActions = z.object({approved:z.boolean(),note}).strict();
const issueActions = z.object({decision:z.enum(['reject','refund']),note}).strict();

function cleanMedia(owner, ids, kinds) {
  if(!Array.isArray(ids))return [];
  return [...new Set(ids)].slice(0,12).flatMap(id=>{
    const row=db.prepare("SELECT id,name,mime_type,kind FROM shared_media WHERE id=? AND owner_id=? AND scan_status='clean'").get(id,owner);
    return row&&kinds.includes(row.kind)?[row]:[];
  });
}
function listingMedia(productId, owner) {
  const row=db.prepare('SELECT data_json FROM shared_products WHERE product_id=?').get(productId);
  const d=parse(row?.data_json);return cleanMedia(owner,[...(Array.isArray(d.mediaIds)?d.mediaIds:[]),...(d.posterId?[d.posterId]:[])],['image','video']);
}
// Explicit columns: no passwords, private contact details, wallet credentials,
// unrelated chat messages, or raw private-media paths in queue responses.
function reportTarget(r) {
  const id=r.target_id;
  let rows=[];
  switch(r.kind) {
    case 'product': rows=db.prepare("SELECT p.name AS title,p.description AS body,s.owner_id AS owner_id,'product' AS source FROM products p JOIN stores s ON s.id=p.store_id WHERE p.id=?").all(id);break;
    case 'post': rows=db.prepare("SELECT 'Social post' AS title,caption AS body,author_id AS owner_id,'social_post' AS source FROM shared_social_posts WHERE id=? UNION ALL SELECT 'Product post',caption,author_id,'product_post' FROM shared_posts WHERE id=?").all(id,id);break;
    case 'comment': rows=db.prepare("SELECT 'Product comment' AS title,body,user_id AS owner_id,'product_comment' AS source FROM product_comments WHERE id=? UNION ALL SELECT 'Social comment',body,user_id,'social_comment' FROM shared_social_comments WHERE id=?").all(id,id);break;
    case 'story': rows=db.prepare("SELECT 'Story' AS title,caption AS body,owner_id,'story' AS source FROM shared_stories WHERE id=?").all(id);break;
    case 'review': rows=db.prepare("SELECT 'Review' AS title,body,user_id AS owner_id,'review' AS source FROM shared_reviews WHERE id=?").all(id);break;
    case 'account': rows=db.prepare("SELECT name AS title,role AS body,id AS owner_id,'account' AS source FROM users WHERE id=?").all(id);break;
    case 'message': rows=db.prepare("SELECT 'Reported private message' AS title,m.body,m.sender_id AS owner_id,'message' AS source FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=? AND (c.buyer_id=? OR c.seller_id=?)").all(id,r.user_id,r.user_id);break;
  }
  if (rows.length!==1) return null;
  const t=rows[0]; let media=[];
  if(t.source==='product')media=listingMedia(id,t.owner_id);
  else if(t.source==='social_post')media=cleanMedia(t.owner_id,parse(db.prepare('SELECT media_ids_json FROM shared_social_posts WHERE id=?').get(id)?.media_ids_json,[]),['image','video']);
  else if(t.source==='story'){const item=db.prepare('SELECT m.owner_id,m.id FROM shared_stories s JOIN shared_media m ON m.id=s.media_id WHERE s.id=?').get(id);if(item)media=cleanMedia(item.owner_id,[item.id],['image','video']);}
  else if(t.source==='review')media=cleanMedia(t.owner_id,parse(db.prepare('SELECT photos_json FROM shared_reviews WHERE id=?').get(id)?.photos_json,[]),['review','image']);
  else if(t.source==='message'){const item=db.prepare('SELECT attachment_id FROM shared_message_meta WHERE message_id=?').get(id);media=cleanMedia(t.owner_id,[item?.attachment_id].filter(Boolean),['chat_image','chat_video','voice']);}
  return {...t,media,body:String(t.body||'').slice(0,4000),canHide:['product','social_post','product_post','product_comment','social_comment','review','story'].includes(t.source)};
}
// Keep suspected child-safety material out of general staff image previews,
// even if the same media was also attached to an ordinary report. Bound the
// scan; if the safety queue grows beyond this limit, fail closed for previews.
function restrictedReportMedia() {
  const reports=db.prepare("SELECT * FROM shared_reports WHERE reason='child_safety' LIMIT 501").all();
  if(reports.length>500)return null;
  return new Set(reports.flatMap(r=>(reportTarget(r)?.media||[]).map(m=>m.id)));
}
function withoutRestrictedMedia(media,restricted) {
  return restricted ? media.filter(m=>!restricted.has(m.id)) : [];
}
export function resolveAdminReport(adminId, reportId, input) {
  assertAdmin(adminId); const d=reportActions.parse(input);
  return transaction(()=>{
    const r=db.prepare('SELECT * FROM shared_reports WHERE id=?').get(reportId);
    if(!r) throw new HttpError(404,'Report not found.');
    const target=reportTarget(r);
    if(d.hide && !target?.canHide) throw new HttpError(422,'This target needs separate account or private-message review. Record the review outcome instead.');
    const result=db.prepare("UPDATE shared_reports SET status='resolved',resolution=? WHERE id=? AND status='pending'").run(d.note,reportId);
    if(result.changes!==1) throw new HttpError(409,'This report has already been reviewed.');
    if(d.hide) {
      if(target.source==='product') {
        adminReviewProduct({role:'admin',user_id:adminId},r.target_id,{action:'hide',note:d.note});
        db.prepare('UPDATE shared_posts SET active=0 WHERE product_id=?').run(r.target_id);
      } else if(target.source==='social_post') db.prepare('UPDATE shared_social_posts SET active=0 WHERE id=?').run(r.target_id);
      else if(target.source==='story') db.prepare('UPDATE shared_stories SET active=0 WHERE id=?').run(r.target_id);
      else if(target.source==='product_post') db.prepare('UPDATE shared_posts SET active=0 WHERE id=?').run(r.target_id);
      else if(target.source==='product_comment') db.prepare('UPDATE product_comments SET is_deleted=1 WHERE id=?').run(r.target_id);
      else if(target.source==='social_comment') db.prepare('UPDATE shared_social_comments SET deleted_at=? WHERE id=? AND deleted_at IS NULL').run(now(),r.target_id);
      else if(target.source==='review') db.prepare('UPDATE shared_reviews SET deleted_at=? WHERE id=? AND deleted_at IS NULL').run(now(),r.target_id);
    }
    audit(adminId,'resolve-report',reportId,{...d,kind:r.kind,targetId:r.target_id});
    return {id:reportId,resolved:true,hidden:d.hide};
  });
}
export function reviewPendingListing(adminId, productId, body) {
  assertAdmin(adminId);const d=listingActions.parse(body);
  return transaction(()=>{
    // Claim the pending row before reading it. A concurrent reviewer cannot
    // approve the same listing with a stale page or revive hidden content.
    const claim=db.prepare("UPDATE shared_products SET updated_at=updated_at WHERE product_id=? AND state='pending_review'").run(productId);
    if(claim.changes!==1) throw new HttpError(409,'This listing is no longer pending review.');
    const result=reviewSharedProduct({role:'admin',user_id:adminId},productId,d.approved);
    db.prepare('UPDATE products SET moderation_note=?,reviewed_by=?,reviewed_at=? WHERE id=?').run(d.note,adminId,now(),productId);
    db.prepare("UPDATE product_moderation SET status=?,note=?,reviewed_by=?,reviewed_at=?,updated_at=? WHERE product_id=? AND item_type='product'").run(d.approved?'approved':'rejected',d.note,adminId,now(),now(),productId);
    audit(adminId,'review-listing',productId,d); return result;
  });
}
export function decideDispute(adminId, issueId, body) {
  assertAdmin(adminId);return resolveIssue(adminId,issueId,issueActions.parse(body));
}
const issueSelect=`SELECT i.id,i.line_id,i.kind,i.reason,i.evidence_json,i.status,i.resolution,i.created_at,o.id AS order_id,o.buyer_id,o.seller_id,o.status AS order_status,
  b.name AS buyer_name,s.name AS seller_name,p.name AS product_name,l.quantity,l.seller_kobo+l.commission_kobo+l.platform_kobo AS line_amount_kobo,
  l.refund_state,l.fulfilled_at,l.eligible_at,r.id AS refund_id,r.status AS refund_status,r.amount_kobo AS refund_amount_kobo
  FROM shared_issues i JOIN shared_order_lines l ON l.id=i.line_id JOIN shared_orders o ON o.id=l.order_id
  JOIN users b ON b.id=o.buyer_id JOIN users s ON s.id=o.seller_id JOIN products p ON p.id=l.product_id LEFT JOIN shared_refunds r ON r.issue_id=i.id`;
function issueEvidence(row) {
  const ids=parse(row.evidence_json,[]); if(!Array.isArray(ids)) return [];
  const submitted=[...new Set(ids)].slice(0,10).flatMap(id=>{
    const f=db.prepare("SELECT id,name,mime_type,bytes FROM shared_media WHERE id=? AND owner_id IN (?,?) AND scan_status='clean' AND kind IN ('receipt','evidence','document')").get(id,row.buyer_id,row.seller_id);
    return f?[f]:[];
  });
  return [...submitted,...disputePreparationEvidence(row.line_id,row.seller_id)];
}
function viewIssue(row) {const {evidence_json,...data}=row;return {...data,evidence:issueEvidence(row)};}
export function getIssueEvidence(adminId, issueId, mediaId) {
  assertAdmin(adminId);const issue=db.prepare(issueSelect+' WHERE i.id=?').get(issueId);
  if(!issue || !issueEvidence(issue).some(e=>e.id===mediaId)) throw new HttpError(404,'Evidence not found for this case.');
  const media=db.prepare("SELECT * FROM shared_media WHERE id=? AND owner_id IN (?,?) AND scan_status='clean' AND kind IN ('receipt','evidence','document','delivery_photo','delivery_video')").get(mediaId,issue.buyer_id,issue.seller_id);
  if(!media) throw new HttpError(404,'Evidence not found.');
  audit(adminId,'view-dispute-evidence',issueId,{mediaId});return media;
}
export function operationsQueue(adminId, query={}) {
  assertAdmin(adminId);
  const section=z.enum(kinds).default('reports').parse(query.section), filter=z.enum(['pending','all']).default('pending').parse(query.filter), p=page({limit:query.limit||20,offset:query.offset});
  const counts={reports:Number(db.prepare("SELECT COUNT(*) AS n FROM shared_reports WHERE status='pending'").get().n),disputes:Number(db.prepare("SELECT COUNT(*) AS n FROM shared_issues WHERE status='open'").get().n),listings:Number(db.prepare("SELECT COUNT(*) AS n FROM shared_products WHERE state='pending_review'").get().n)};
  const restricted=(section==='reports'||section==='listings')?restrictedReportMedia():null;
  let entries;
  if(section==='reports') entries=db.prepare(`SELECT r.id,r.kind,r.target_id,r.reason,r.details,r.status,r.resolution,r.created_at,r.user_id,u.name AS reporter FROM shared_reports r JOIN users u ON u.id=r.user_id ${filter==='pending'?"WHERE r.status='pending'":''} ORDER BY CASE WHEN r.reason='child_safety' AND r.status='pending' THEN 0 ELSE 1 END,r.created_at ${filter==='pending'?'ASC':'DESC'},r.id LIMIT ? OFFSET ?`).all(p.limit,p.offset).map(r=>{const target=reportTarget(r);return {...r,target:target?{...target,media:r.reason==='child_safety'?[]:withoutRestrictedMedia(target.media,restricted)}:null,priority:r.reason==='child_safety'?'urgent':'standard',overdue:r.status==='pending'&&Date.now()-Date.parse(r.created_at)>(r.reason==='child_safety'?3600000:86400000)};});
  else if(section==='disputes') entries=db.prepare(issueSelect+` ${filter==='pending'?"WHERE i.status IN ('open','refund_pending')":''} ORDER BY CASE WHEN i.status='open' THEN 0 ELSE 1 END,i.created_at ${filter==='pending'?'ASC':'DESC'},i.id LIMIT ? OFFSET ?`).all(p.limit,p.offset).map(viewIssue);
  else entries=db.prepare(`SELECT p.id,p.name,p.category,p.description,p.price_kobo,p.moderation_status,p.moderation_note,p.risk_level,p.moderation_reasons,s.name AS store_name,u.name AS seller_name,s.owner_id,x.state,x.updated_at FROM shared_products x JOIN products p ON p.id=x.product_id JOIN stores s ON s.id=p.store_id JOIN users u ON u.id=s.owner_id WHERE x.state ${filter==='pending'?"='pending_review'":"IN ('pending_review','published','scheduled','rejected','paused')"} ORDER BY x.updated_at ${filter==='pending'?'ASC':'DESC'},p.id LIMIT ? OFFSET ?`).all(p.limit,p.offset).map(({owner_id,...row})=>({...row,media:withoutRestrictedMedia(listingMedia(row.id,owner_id),restricted)}));
  return {section,filter,counts,entries,offset:p.offset,limit:p.limit};
}

export function getOperationsMedia(adminId,section,recordId,mediaId) {
  assertAdmin(adminId);let allowed=[];
  if(section==='reports'){const r=db.prepare('SELECT * FROM shared_reports WHERE id=?').get(recordId);if(r?.reason==='child_safety') throw new HttpError(403,'Child-safety evidence requires a designated restricted review process.');if(r)allowed=reportTarget(r)?.media||[];}
  else if(section==='listings'){const row=db.prepare('SELECT s.owner_id FROM shared_products x JOIN products p ON p.id=x.product_id JOIN stores s ON s.id=p.store_id WHERE x.product_id=?').get(recordId);if(row)allowed=listingMedia(recordId,row.owner_id);}
  const restricted=restrictedReportMedia();
  if(!restricted || restricted.has(mediaId)) throw new HttpError(403,'This media requires a designated restricted review process.');
  if(!allowed.some(m=>m.id===mediaId))throw new HttpError(404,'Media is not attached to this review.');
  const media=db.prepare("SELECT * FROM shared_media WHERE id=? AND scan_status='clean'").get(mediaId);if(!media)throw new HttpError(404,'Media not found.');
  audit(adminId,'view-moderation-media',recordId,{mediaId,section});return media;
}
