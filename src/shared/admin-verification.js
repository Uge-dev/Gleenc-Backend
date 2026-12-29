import { db } from '../db/database.js';
import { assertAdmin, audit, page, parse, identifier } from './core.js';
import { HttpError } from '../lib/http-error.js';
import { verificationPayout, verificationRevision, verificationEvidence, completeVerificationEvidence } from './verification.js';

export function verificationQueue(adminId, query = {}) {
  assertAdmin(adminId);
  const { limit, offset } = page(query);
  const filter = query.filter === 'all' ? 'all' : 'pending';
  const where = filter === 'pending' ? "v.status='under_review'" : "v.requested_tier>=2";
  const {count} = db.prepare("SELECT COUNT(*) AS count FROM shared_verification WHERE status='under_review'").get();
  const entries = db.prepare(`SELECT v.user_id,v.approved_tier,v.requested_tier,v.status,v.updated_at,u.name,u.is_active
    FROM shared_verification v JOIN users u ON u.id=v.user_id WHERE ${where} ORDER BY v.updated_at DESC,v.user_id LIMIT ? OFFSET ?`).all(limit,offset);
  return { filter,limit,offset,pending:Number(count),entries };
}
function submissionRow(userId) {
  identifier.parse(userId);
  const row=db.prepare(`SELECT v.*,u.name,u.email_verified,u.is_active FROM shared_verification v JOIN users u ON u.id=v.user_id WHERE v.user_id=? AND v.requested_tier>=2`).get(userId);
  if(!row) throw new HttpError(404,'Verification case not found.');
  return row;
}
export function verificationCase(adminId,userId) {
  assertAdmin(adminId);
  const row=submissionRow(userId), s=parse(row.data_json)||{}, payout=verificationPayout(userId,s.legalName);
  const files=verificationEvidence(userId,s);
  audit(adminId,'staff-verification-opened',userId,{tier:Number(row.requested_tier)});
  return {
    userId, name:row.name, active:!!row.is_active, emailVerified:!!row.email_verified,
    approvedTier:Number(row.approved_tier), requestedTier:Number(row.requested_tier), status:row.status, updatedAt:row.updated_at,
    reason:row.reason, revision:verificationRevision(row,payout), evidenceComplete:completeVerificationEvidence(files,row.requested_tier),
    submission:{ legalName:s.legalName||'',documentType:s.documentType||'',address:s.address||'',businessName:s.businessName||'',sourceOfGoods:s.sourceOfGoods||'' },
    payout:{ linked:payout.linked,nameMatches:payout.nameMatches,accountName:payout.row?.account_name||'',bankCode:payout.row?.bank_code||'',last4:payout.row?.account_last4||'' },
    files,
  };
}
export function getVerificationEvidence(adminId,userId,mediaId) {
  assertAdmin(adminId);
  const row=submissionRow(userId);
  identifier.parse(mediaId);
  if(!verificationEvidence(userId,parse(row.data_json)).some(file=>file.id===mediaId&&file.available))
    throw new HttpError(404,'Verification evidence not found.');
  const media=db.prepare("SELECT * FROM shared_media WHERE id=? AND owner_id=? AND kind IN ('document','evidence') AND scan_status='clean' AND COALESCE(public_url,'')=''").get(mediaId,userId);
  if(!media) throw new HttpError(404,'Verification evidence not found.');
  audit(adminId,'staff-verification-evidence',userId,{mediaId});
  return media;
}
