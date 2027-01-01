import express from 'express';
import rateLimit from 'express-rate-limit';
import { db } from '../db/database.js';
import { person } from '../shared/social.js';
import { mobilePublicOrigin, PUBLIC_MOBILE_ORIGIN } from '../shared/public-mobile-origin.js';
import { getSocialPost } from '../shared/community.js';
import { productRow, publicProduct } from '../shared/catalogue.js';
import { cloudMediaUrl } from '../shared/media-file-storage.js';

export const sharePreviewRouter = express.Router();
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
const publicOrigin = () => mobilePublicOrigin('SHARE_PUBLIC_ORIGIN');
export const sharePreviewsAvailable = () => !!publicOrigin();
function safeImage(value, origin) {
  if (typeof value !== 'string') return null;
  if (/^\/api\/v2\/media\/[\w-]+\/public$/.test(value)) return origin + value;
  try { const local = new URL(value); if ((local.origin === origin || (origin === PUBLIC_MOBILE_ORIGIN && local.origin === 'https://gleank.onrender.com')) && /^\/api\/v2\/media\/[\w-]+\/public$/.test(local.pathname) && !local.search && !local.hash) return origin + local.pathname; } catch {}
  const cloud = cloudMediaUrl(value);
  if (!cloud || !new URL(cloud).pathname.includes('/image/upload/')) return null;
  return cloud;
}
function videoPoster(value) {
  const cloud = cloudMediaUrl(value);
  if (!cloud) return null;
  const url = new URL(cloud);
  if (!url.pathname.includes('/video/upload/') || !/\.mp4$/i.test(url.pathname)) return null;
  url.pathname = url.pathname.replace('/video/upload/', '/video/upload/so_0,w_960,c_limit/').replace(/\.mp4$/i, '.jpg');
  return url.href;
}
export function shareContentTarget(kind, id, post, development = false) {
  if (!/^[\w-]{1,140}$/.test(id) || !['social','product','profile'].includes(kind)) return null;
  const scheme = development ? 'gleencit-dev' : 'gleencexpo';
  if (kind === 'social') return scheme + '://social-detail?id=' + encodeURIComponent(id);
  if (kind === 'profile') return scheme + '://store?userId=' + encodeURIComponent(id);
  return scheme + '://product?productId=' + encodeURIComponent(id) + (typeof post === 'string' && /^[\w-]{1,140}$/.test(post) ? '&postId=' + encodeURIComponent(post) : '');
}
export function sharePreviewHtml({ title, description, image, target, preview, profile = false, developmentTarget }) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + escape(title) + '</title><link rel="canonical" href="' + escape(preview) + '"><meta property="og:type" content="website"><meta property="og:title" content="' + escape(title) +
    '"><meta property="og:description" content="' + escape(description) + '"><meta property="og:url" content="' + escape(preview) + '">' +
    (image ? '<meta property="og:image" content="' + escape(image) + '"><meta property="twitter:card" content="summary_large_image">' : '') +
    '<style>body{margin:0;background:#f7f7f7;color:#171717;font:16px system-ui,sans-serif}main{max-width:460px;margin:30px auto;padding:24px;border-radius:22px;background:white}header{font-weight:800;color:#ff3c00;font-size:23px}h1{margin:22px 0 12px;font-size:25px;overflow-wrap:anywhere}img{width:100%;height:auto;max-height:440px;object-fit:contain;border-radius:14px;background:#f4f4f4}p{line-height:1.5;overflow-wrap:anywhere}a.open{display:block;padding:15px;text-align:center;background:#ff3c00;color:white;border-radius:14px;text-decoration:none;font-weight:700}small{display:block;text-align:center;color:#666;margin-top:16px}</style>' +
    '</head><body><main><header>GleencIt</header><h1>' + escape(title) + '</h1>' + (image ? '<img src="' + escape(image) + '" alt="">' : '') +
    '<p>' + escape(description) + '</p><a class="open" href="' + escape(target) + '">' + (profile ? 'Open profile in GleencIt' : 'Open post in GleencIt') + '</a>' +
    (developmentTarget ? '<p><a href="' + escape(developmentTarget) + '">Open GleencIt Dev</a></p>' : '') + '<small>Install GleencIt if you do not have the app yet.</small></main></body></html>';
}
sharePreviewRouter.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false }));
export function serveSharePreview(req, res) {
  const origin = publicOrigin();
  if (!origin || !['social','product','profile'].includes(req.params.kind) || !/^[\w-]{1,140}$/.test(req.params.id)) return res.sendStatus(404);
  try {
    if (req.params.kind === 'profile') {
      const account = db.prepare("SELECT id FROM users WHERE id=? AND is_active=1 AND email_verified=1 AND role IN ('buyer','seller')").get(req.params.id);
      if (!account) return res.set('Cache-Control', 'no-store').sendStatus(404);
      const data = person(account.id);
      const title = (data.name || 'GleencIt member') + ' on GleencIt';
      const description = [data.username ? '@' + data.username : '', data.bio || ''].filter(Boolean).join(' · ').slice(0, 240);
      const preview = new URL('/share/profile/' + encodeURIComponent(account.id), origin);
      const target = shareContentTarget('profile', account.id);
      const developmentTarget = req.query.dev === '1' ? shareContentTarget('profile', account.id, undefined, true) : undefined;
      res.set('Content-Security-Policy', "default-src 'none'; img-src 'self' https://res.cloudinary.com; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'").set('Cache-Control', 'no-store').type('html').send(sharePreviewHtml({ title, description, image: safeImage(data.avatarUrl, origin), target, preview: preview.href, profile: true, developmentTarget }));
      return;
    }
    const social = req.params.kind === 'social';
    // Always use guest-visible lookups. Never reveal private, archived or scheduled content.
    const data = social ? getSocialPost('', req.params.id) : publicProduct(productRow(req.params.id, ''));
    const title = social ? (data.author?.name || 'GleencIt') + ' on GleencIt' : data.name;
    const description = String(social ? data.quoteText || data.caption || '' : data.shortDescription || data.description || '').slice(0, 240);
    // Preserve only a public active product post belonging to this product.
    const post = !social && typeof req.query.post === 'string' && /^[\w-]{1,140}$/.test(req.query.post)
      ? db.prepare("SELECT p.id FROM shared_posts p JOIN users u ON u.id=p.author_id WHERE p.id=? AND p.product_id=? AND p.active=1 AND u.is_active=1").get(req.query.post, req.params.id)?.id : undefined;
    const target = shareContentTarget(req.params.kind, req.params.id, post);
    const developmentTarget = req.query.dev === '1' ? shareContentTarget(req.params.kind, req.params.id, post, true) : undefined;
    const image = (!social && safeImage(data.posterUrl, origin)) || (data.media || []).map(item => item.kind === 'image' ? safeImage(item.url, origin) : null).find(Boolean) || (data.media || []).map(item => item.kind === 'video' ? videoPoster(item.url) : null).find(Boolean) || null;
    const preview = new URL('/share/' + req.params.kind + '/' + encodeURIComponent(req.params.id), origin);
    if (post) preview.searchParams.set('post', post);
    res.set('Content-Security-Policy', "default-src 'none'; img-src 'self' https://res.cloudinary.com; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'").set('Cache-Control', 'public, max-age=60').type('html').send(sharePreviewHtml({ title, description, image, target, preview: preview.href, developmentTarget }));
  } catch { res.set('Cache-Control', 'no-store').sendStatus(404); }
}
sharePreviewRouter.get('/:kind/:id', serveSharePreview);
