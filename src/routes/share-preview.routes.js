import express from 'express';
import rateLimit from 'express-rate-limit';
import { db } from '../db/database.js';
import { person } from '../shared/social.js';
import { env } from '../config/env.js';
import { getSocialPost } from '../shared/community.js';
import { productRow, publicProduct } from '../shared/catalogue.js';
import { cloudMediaUrl } from '../shared/media-file-storage.js';

export const sharePreviewRouter = express.Router();
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
function publicOrigin() {
  try {
    const url = new URL(process.env.SHARE_PUBLIC_ORIGIN || process.env.RENDER_EXTERNAL_URL || '');
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url.origin : null;
  } catch { return null; }
}
export const sharePreviewsAvailable = () => !!publicOrigin();
function safeImage(value, origin) {
  if (typeof value !== 'string') return null;
  if (/^\/api\/v2\/media\/[\w-]+\/public$/.test(value)) return origin + value;
  try { const local = new URL(value); if (local.origin === origin && /^\/api\/v2\/media\/[\w-]+\/public$/.test(local.pathname) && !local.search && !local.hash) return local.href; } catch {}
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
export function sharePreviewHtml({ title, description, image, target, preview, profile = false }) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + escape(title) + '</title><meta property="og:type" content="website"><meta property="og:title" content="' + escape(title) +
    '"><meta property="og:description" content="' + escape(description) + '"><meta property="og:url" content="' + escape(preview) + '">' +
    (image ? '<meta property="og:image" content="' + escape(image) + '"><meta property="twitter:card" content="summary_large_image">' : '') +
    '</head><body><main><h1>' + escape(title) + '</h1>' + (image ? '<img src="' + escape(image) + '" alt="" width="320">' : '') +
    '<p>' + escape(description) + '</p><p><a href="' + escape(target) + '">' + (profile ? 'Open profile in GleencIt' : 'Open post on GleencIt') + '</a></p></main></body></html>';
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
      const target = 'gleencexpo://store?userId=' + encodeURIComponent(account.id);
      res.set('Content-Security-Policy', "default-src 'none'; img-src 'self' https://res.cloudinary.com; base-uri 'none'; form-action 'none'").set('Cache-Control', 'no-store').type('html').send(sharePreviewHtml({ title, description, image: safeImage(data.avatarUrl, origin), target, preview: preview.href, profile: true }));
      return;
    }
    const social = req.params.kind === 'social';
    // Always use guest-visible lookups. Never reveal private, archived or scheduled content.
    const data = social ? getSocialPost('', req.params.id) : publicProduct(productRow(req.params.id, ''));
    const title = social ? (data.author?.name || 'GleencIt') + ' on GleencIt' : data.name;
    const description = String(social ? data.quoteText || data.caption || '' : data.shortDescription || data.description || '').slice(0, 240);
    const target = new URL((social ? '/social/' : '/products/') + encodeURIComponent(req.params.id), env.frontendUrl);
    if (!social && typeof req.query.post === 'string' && /^[\w-]{1,140}$/.test(req.query.post)) target.searchParams.set('post', req.query.post);
    const image = (!social && safeImage(data.posterUrl, origin)) || (data.media || []).map(item => item.kind === 'image' ? safeImage(item.url, origin) : null).find(Boolean) || (data.media || []).map(item => item.kind === 'video' ? videoPoster(item.url) : null).find(Boolean) || null;
    const preview = new URL('/share/' + req.params.kind + '/' + encodeURIComponent(req.params.id), origin);
    if (!social && target.searchParams.has('post')) preview.searchParams.set('post', target.searchParams.get('post'));
    res.set('Content-Security-Policy', "default-src 'none'; img-src 'self' https://res.cloudinary.com; base-uri 'none'; form-action 'none'").set('Cache-Control', 'public, max-age=60').type('html').send(sharePreviewHtml({ title, description, image, target: target.href, preview: preview.href }));
  } catch { res.set('Cache-Control', 'no-store').sendStatus(404); }
}
sharePreviewRouter.get('/:kind/:id', serveSharePreview);
