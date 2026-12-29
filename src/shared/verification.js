import { accountEvent } from "./account-events.js";
import { z } from 'zod';
import { db, transaction } from '../db/database.js';
import { HttpError } from '../lib/http-error.js';
import { ownedMedia } from './media.js';
import { assertUser, id, now, json, parse, audit, notify,lockUsers, identifier, assertAdmin, hash } from './core.js';
export function migrateVerification() {
    db.exec(`CREATE TABLE IF NOT EXISTS shared_verification (user_id TEXT PRIMARY KEY REFERENCES users(id), approved_tier INTEGER NOT NULL DEFAULT 0, requested_tier INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'not_started', data_json TEXT NOT NULL DEFAULT '{}', reason TEXT NOT NULL DEFAULT '', reviewed_by TEXT, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS shared_phone_checks(user_id TEXT PRIMARY KEY REFERENCES users(id),phone TEXT NOT NULL,expires_at TEXT NOT NULL);`);
}
export function tierPolicy() {
    const limits = [0, 20000000, 500000000, null];
    return { version: '2026-11-09', enforced: process.env.SELLER_TIER_ENFORCEMENT === 'true', highValueEnforced: true, tiers: [{ tier: 1, name: 'Basic seller', limitKobo: limits[1], requirements: ['Verified email', 'Complete profile', 'Selling details'] }, { tier: 2, name: 'Identity verified', limitKobo: limits[2], requirements: ['Tier 1', 'Identity document', 'Identity review', 'Payout account ownership check'] }, { tier: 3, name: 'Enhanced verification', limitKobo: limits[3], requirements: ['Tier 2', 'Address or business evidence', 'Source-of-goods information', 'Enhanced manual review'] }], phoneAvailable: !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_VERIFY_SERVICE_SID) };
}
// Shared payout identity comparison; do not expose the recipient code to clients.
export const normalizedPayoutName = value => String(value || '').normalize('NFKD').replace(/[^\p{L}\p{N} ]/gu, ' ').trim().toLowerCase().split(/\s+/).filter(Boolean).sort().join(' ');
export function verificationPayout(userId, legalName) {
    const row = db.prepare('SELECT account_name,bank_code,account_last4,recipient_code,updated_at FROM commerce_payout_recipients WHERE user_id=?').get(userId);
    const linked = Boolean(row?.recipient_code && row?.account_name && /^\d{4}$/.test(row?.account_last4 || ''));
    const normalized = normalizedPayoutName(legalName);
    return { linked, nameMatches: linked && !!normalized && normalized === normalizedPayoutName(row.account_name), row };
}
export function verificationRevision(row, payout) {
    return hash(json([row.user_id,row.updated_at,row.status,row.approved_tier,row.requested_tier,row.data_json,payout.row?.recipient_code || '',payout.row?.account_name || '',payout.row?.bank_code || '',payout.row?.account_last4 || '',payout.row?.updated_at || '']));
}
export function verificationEvidence(userId, submission) {
    const entries = [];
    for (const [purpose, ids] of [['identity', submission?.documentIds], ['address', submission?.addressEvidenceIds]]) {
        for (const mediaId of Array.isArray(ids) ? [...new Set(ids)] : []) {
            const media = db.prepare("SELECT id,name,mime_type,bytes FROM shared_media WHERE id=? AND owner_id=? AND kind IN ('document','evidence') AND scan_status='clean' AND COALESCE(public_url,'')=''").get(mediaId,userId);
            entries.push({ id:mediaId,purpose,available:!!media,name:media?.name || '',mimeType:media?.mime_type || '',bytes:media?.bytes || 0 });
        }
    }
    return entries;
}
export function completeVerificationEvidence(files,tier) {
    const identity = files.filter(file=>file.purpose==='identity');
    const address = files.filter(file=>file.purpose==='address');
    return identity.length>0 && files.every(file=>file.available) && (Number(tier)!==3 || (address.length>0 && address.every(file=>!identity.some(i=>i.id===file.id))));
}
export function verification(userId) {
    return transaction(() => {
        lockUsers([userId]);
        const u = assertUser(userId);
        let r = db.prepare('SELECT * FROM shared_verification WHERE user_id=?').get(userId);
        const p = db.prepare('SELECT username,completed_at FROM account_profiles WHERE user_id=?').get(userId);
        const store = db.prepare("SELECT id FROM stores WHERE owner_id=? AND status='active'").get(userId);
        const selling = db.prepare('SELECT user_id FROM seller_fulfillment_settings WHERE user_id=?').get(userId);
        const checks = { email: !!u.email_verified, phone: !!u.phone_verified, profile: !!p?.completed_at, selling: !!(store && selling) };
        const basic = checks.email && checks.profile && checks.selling;
        if (basic && Number(r?.approved_tier || 0) < 1) {
            db.prepare(`INSERT INTO shared_verification(user_id,approved_tier,status,updated_at)
              VALUES(?,1,'approved',?) ON CONFLICT(user_id) DO UPDATE SET approved_tier=1,
              status=CASE WHEN shared_verification.status='under_review' THEN shared_verification.status ELSE 'approved' END,
              updated_at=excluded.updated_at`).run(userId, now());
            accountEvent(userId, 'tier-approved', { tier: 1 });
            r = db.prepare('SELECT * FROM shared_verification WHERE user_id=?').get(userId);
        }
        const tier = basic ? Math.max(1, Number(r?.approved_tier || 0)) : 0;
        const policy = tierPolicy();
        const submission = parse(r?.data_json);
        const payout = verificationPayout(userId, submission?.legalName);
        return { policy, tier, limitKobo: tier ? policy.tiers[tier - 1].limitKobo : 0,
            status: r?.status === 'under_review' ? 'under_review' : basic ? (r?.status || 'approved') : 'not_started',
            requestedTier: Number(r?.requested_tier || 0), reason: r?.reason || '', checks,
            submission, payoutAccount: { linked:payout.linked, nameMatches:payout.nameMatches },
            missingRequirements: ['email', 'profile', 'selling'].filter(key => !checks[key]),
        };
    });
}
const schema = z.object({ tier: z.number().int().min(2).max(3), legalName: z.string().trim().min(2).max(100), documentType: z.enum(['national_id', 'passport', 'drivers_licence', 'voters_card']), documentIds: z.array(identifier).min(1).max(3), address: z.string().trim().min(5).max(500), addressEvidenceIds: z.array(identifier).max(3).default([]), businessName: z.string().trim().max(120).default(''), sourceOfGoods: z.string().trim().max(2000).default('') }).strict();
export function submitVerification(userId, raw) {
  return transaction(() => {
    lockUsers([userId]);
    const state = verification(userId);
    const previous = state.submission || {};
    const payload = raw?.tier === 3 && state.tier >= 2
        ? { ...raw, legalName: previous.legalName, documentType: previous.documentType, documentIds: previous.documentIds }
        : raw;
    const d = schema.parse(payload);
    if (d.documentType === 'passport' && !(d.tier === 3 && state.tier >= 2 && previous.documentType === 'passport'))
        throw new HttpError(422, 'Choose a National ID, driving licence, or voter card.');
    if (state.tier >= d.tier) throw new HttpError(409, 'This verification tier is already approved.');
    if (state.tier < d.tier - 1)
        throw new HttpError(422, 'Complete the previous verification tier first.');
    if (state.status === 'under_review')
        throw new HttpError(409, 'Your submission is already under review.');
    const files = ownedMedia(userId, [...d.documentIds, ...d.addressEvidenceIds], ['document', 'evidence']);
    if (files.some(file => file.public_url)) throw new HttpError(422, 'Verification files must be private.');
    if (d.tier === 3 && (!d.addressEvidenceIds.length || d.sourceOfGoods.length < 10))
        throw new HttpError(422, 'Add address evidence and source-of-goods information.');
    if (d.tier === 3 && d.addressEvidenceIds.some(mediaId=>d.documentIds.includes(mediaId)))
        throw new HttpError(422, 'Attach separate address or business evidence, not the identity document again.');
    return transaction(() => {
        lockUsers([userId]);
        db.prepare("INSERT INTO shared_verification(user_id,approved_tier,requested_tier,status,data_json,updated_at) VALUES(?,?,?,'under_review',?,?) ON CONFLICT(user_id) DO UPDATE SET requested_tier=excluded.requested_tier,status='under_review',data_json=excluded.data_json,reason='',updated_at=excluded.updated_at").run(userId, state.tier, d.tier, json(d), now());
        audit(userId, 'verification-submit', userId, { tier: d.tier });
        accountEvent(userId, 'verification-submitted', { tier: d.tier });
        return verification(userId);
    });
  });
}
export function reviewVerification(adminId, userId, raw) {
    const d = z.object({ decision: z.enum(['approve', 'needs_changes', 'reject']), reason: z.string().trim().max(1000).default(''), payoutOwnershipConfirmed: z.boolean().default(false), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().parse(raw);
    return transaction(() => {
        lockUsers([adminId,userId]);
        assertAdmin(adminId);
        assertUser(userId);
        const r = db.prepare('SELECT * FROM shared_verification WHERE user_id=?').get(userId);
        if (!r || r.status !== 'under_review')
            throw new HttpError(409, 'No pending verification.');
        const submission = parse(r.data_json);
        const payout = verificationPayout(userId, submission?.legalName);
        if (d.expectedRevision && d.expectedRevision !== verificationRevision(r,payout))
            throw new HttpError(409, 'The submission or payout account changed. Reopen the case before deciding.');
        if (d.decision === 'approve') {
            if (!d.payoutOwnershipConfirmed) throw new HttpError(422, 'Confirm the payout-account ownership review.');
            if (!payout.linked || !payout.nameMatches) throw new HttpError(422, 'The seller must link a payout account matching the submitted legal name.');
            if (!completeVerificationEvidence(verificationEvidence(userId, submission),r.requested_tier))
                throw new HttpError(422, 'Required private verification evidence is missing or unavailable.');
            if (verification(userId).tier < Number(r.requested_tier) - 1)
                throw new HttpError(422, 'The seller no longer meets the previous tier requirements.');
        }
        if (d.decision !== 'approve' && !d.reason)
            throw new HttpError(422, 'Explain what the seller needs to correct.');
        if (d.decision === 'approve')
            db.prepare("UPDATE stores SET verified=1,verification_status='verified',verified_at=?,updated_at=? WHERE owner_id=?").run(now(), now(), userId);
        db.prepare('UPDATE shared_verification SET approved_tier=?,status=?,reason=?,reviewed_by=?,updated_at=? WHERE user_id=?').run(d.decision === 'approve' ? r.requested_tier : r.approved_tier, d.decision === 'approve' ? 'approved' : d.decision, d.reason, adminId, now(), userId);
        audit(adminId, 'verification-review', userId, { decision: d.decision, tier: r.requested_tier });
        notify(userId,'verification',userId,'',{decision:d.decision,tier:r.requested_tier,reason:d.reason});
        if (d.decision === 'approve') accountEvent(userId, 'tier-approved', { tier: Number(r.requested_tier) });
        return verification(userId);
    });
}
// Explicit rollout switch avoids retroactively changing live web behavior before approval.
export function assertListingTier(userId, priceKobo) {
    if (process.env.SELLER_TIER_ENFORCEMENT !== 'true' && priceKobo <= tierPolicy().tiers[0].limitKobo)
        return;
    const v = verification(userId);
    if (!v.tier || (v.limitKobo !== null && priceKobo > v.limitKobo))
        throw new HttpError(403, 'Complete the required seller verification tier before publishing this price.', { requiredTier: tierPolicy().tiers.find(t => t.limitKobo === null || t.limitKobo >= priceKobo)?.tier || 3, limitKobo: v.limitKobo });
}
export async function verifyRequest(route, body) {
    const sid = process.env.TWILIO_ACCOUNT_SID, secret = process.env.TWILIO_AUTH_TOKEN, service = process.env.TWILIO_VERIFY_SERVICE_SID;
    if (!/^AC[a-f0-9]{32}$/i.test(sid || '') || !/^VA[a-f0-9]{32}$/i.test(service || '') || !secret)
        throw new HttpError(503, 'Phone verification is temporarily unavailable.');
    const r = await fetch(`https://verify.twilio.com/v2/Services/${service}/${route}`, { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(sid + ':' + secret).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body), signal: AbortSignal.timeout(10000) });
    if (!r.ok)
        throw new HttpError(503, 'Phone verification could not be completed. Try again later.');
    return r.json();
}
export async function requestPhone(userId, raw) {
    const { phone } = z.object({ phone: z.string().regex(/^\+[1-9]\d{7,14}$/) }).strict().parse(raw);
    const existing = db.prepare('SELECT * FROM shared_phone_checks WHERE user_id=?').get(userId);
    if (existing && Date.parse(existing.expires_at) > Date.now() + 9 * 60000)
        throw new HttpError(429, 'Wait one minute before requesting another code.');
    await verifyRequest('Verifications', { To: phone, Channel: 'sms' });
    db.prepare('INSERT INTO shared_phone_checks(user_id,phone,expires_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET phone=excluded.phone,expires_at=excluded.expires_at').run(userId, phone, new Date(Date.now() + 10 * 60000).toISOString());
    return { message: 'Verification code sent.' };
}
export async function confirmPhone(userId, raw) {
    const { code } = z.object({ code: z.string().regex(/^\d{4,10}$/) }).strict().parse(raw);
    const r = db.prepare('SELECT * FROM shared_phone_checks WHERE user_id=?').get(userId);
    if (!r || r.expires_at <= now())
        throw new HttpError(422, 'Request a new phone verification code.');
    const result = await verifyRequest('VerificationCheck', { To: r.phone, Code: code });
    if (result.status !== 'approved')
        throw new HttpError(422, 'The code is incorrect or expired.');
    return transaction(() => { lockUsers([userId]); const current = db.prepare('SELECT * FROM shared_phone_checks WHERE user_id=?').get(userId); if (!current || current.phone !== r.phone || current.expires_at !== r.expires_at)
        throw new HttpError(409, 'Request a new verification code.'); db.prepare('UPDATE users SET phone=?,phone_verified=1,phone_verified_at=?,updated_at=? WHERE id=?').run(r.phone, now(), now(), userId); db.prepare('DELETE FROM shared_phone_checks WHERE user_id=?').run(userId); audit(userId, 'phone-verified', userId); return { verified: true }; });
}
