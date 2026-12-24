import { db } from '../db/database.js';
import { HttpError } from '../lib/http-error.js';
import { now } from './core.js';

export const deliveryEvidenceRequired=()=>process.env.DELIVERY_EVIDENCE_REQUIRED==='true';
const fields={unboxedPhotoId:'delivery_photo',boxedPhotoId:'delivery_photo',packingVideoId:'delivery_video'};
export function attachPreparationEvidence(userId,packageId,stage,existing={},input={}) {
  const required=deliveryEvidenceRequired(), next={...existing};
  const expected=stage==='available'?['unboxedPhotoId']:stage==='packed'?['unboxedPhotoId','boxedPhotoId','packingVideoId']:[];
  if(!expected.length && Object.keys(input).length)throw new HttpError(422,'Preparation evidence can only be attached during preparation.');
  for(const field of Object.keys(input)){
    if(!expected.includes(field))throw new HttpError(422,'This evidence is not appropriate for the current delivery step.');
    if(next[field]&&next[field]!==input[field])throw new HttpError(409,'Previously submitted preparation evidence cannot be replaced.');
  }
  // The transition is atomic: ownership, media purpose, freshness and reuse
  // are checked before any evidence or package status is committed.
  for(const field of expected){
    const mediaId=input[field];
    if(!mediaId||mediaId===next[field])continue;
    const kind=fields[field];
    const row=db.prepare("SELECT id,owner_id,kind,mime_type,public_url,created_at FROM shared_media WHERE id=? AND scan_status='clean'").get(mediaId);
    const uploadedAt=Date.parse(row?.created_at||'');
    if(!row||row.owner_id!==userId||row.kind!==kind||row.public_url||
       !(kind==='delivery_photo'?row.mime_type.startsWith('image/'):row.mime_type==='video/mp4')||
       !Number.isFinite(uploadedAt)||uploadedAt>Date.now()+60_000||uploadedAt<Date.now()-30*60_000)
      throw new HttpError(422,'Capture and upload fresh private evidence for this delivery step.');
    const attached=db.prepare("INSERT INTO shared_delivery_evidence(media_id,package_id,stage,evidence_type,submitted_at) VALUES(?,?,?,?,?) ON CONFLICT(media_id) DO NOTHING").run(mediaId,packageId,stage,field,now());
    if(attached.changes!==1)throw new HttpError(409,'This evidence has already been used for a delivery.');
    next[field]=mediaId;
  }
  if(required&&expected.some(field=>!next[field]))throw new HttpError(422,stage==='available'?'Capture the unboxed product photo first.':'Capture the unboxed and boxed photos and record a packing video before continuing.');
  return next;
}
export function deliveryEvidenceAccess(userId,mediaId) {
  return !!db.prepare(`SELECT 1 FROM shared_delivery_evidence e JOIN shared_packages p ON p.id=e.package_id JOIN shared_order_lines l ON l.id=p.line_id JOIN shared_orders o ON o.id=l.order_id JOIN shared_checkouts c ON c.id=o.checkout_id WHERE e.media_id=? AND c.status='paid' AND (o.buyer_id=? OR o.seller_id=?)`).get(mediaId,userId,userId);
}
export function disputePreparationEvidence(lineId,sellerId) {
  return db.prepare(`SELECT m.id,CASE e.evidence_type WHEN 'unboxedPhotoId' THEN 'Unboxed product photo' WHEN 'boxedPhotoId' THEN 'Boxed product photo' WHEN 'packingVideoId' THEN 'Packing video' ELSE m.name END AS name,m.mime_type,m.bytes,e.evidence_type,e.submitted_at
    FROM shared_order_lines target JOIN shared_packages p ON p.line_id=target.id OR (p.unit_index=-1 AND EXISTS(SELECT 1 FROM shared_order_lines owner WHERE owner.id=p.line_id AND owner.order_id=target.order_id AND owner.product_id=target.product_id))
    JOIN shared_delivery_evidence e ON e.package_id=p.id JOIN shared_media m ON m.id=e.media_id
    WHERE target.id=? AND m.owner_id=? AND m.scan_status='clean' AND m.public_url='' AND m.kind IN ('delivery_photo','delivery_video')
    ORDER BY e.submitted_at DESC,e.media_id LIMIT 12`).all(lineId,sellerId);
}
