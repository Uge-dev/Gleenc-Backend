// Applies to new quotes only; paid checkout snapshots are immutable.
export const MAX_MARKUP_BPS = 1000;
export function affiliateBps(details) {
  const n = Number(details?.affiliateCommissionPercent || 0);
  return details?.reshareEnabled !== false && Number.isInteger(n) && n >= 5 && n <= 10 ? n * 100 : 0;
}
export function referralTerms(details, post) {
  if (!post?.original_id) return { commissionMode: 'none', markupBps: 0, affiliateBps: 0 };
  const rate = affiliateBps(details);
  return rate ? { commissionMode: 'seller_funded', markupBps: 0, affiliateBps: rate } :
    { commissionMode: 'buyer_funded', markupBps: Math.min(MAX_MARKUP_BPS, Math.max(0, Number(post.markup_bps) || 0)), affiliateBps: 0 };
}
