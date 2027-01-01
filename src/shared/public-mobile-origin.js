// The API and public mobile entry points share the custom HTTPS origin.
// Recognize the old Render hostname, but never generate it for new mobile URLs.
export const PUBLIC_MOBILE_ORIGIN = 'https://api.gleenc.com';
const LEGACY_RENDER = 'https://gleank.onrender.com';
export function mobilePublicOrigin(setting, { allowLocal = false, fallback = true } = {}) {
  try {
    const configured = process.env[setting] || (fallback ? process.env.RENDER_EXTERNAL_URL : '') || (process.env.NODE_ENV === 'production' ? PUBLIC_MOBILE_ORIGIN : '');
    const url = new URL(configured);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    if (url.origin === LEGACY_RENDER) return PUBLIC_MOBILE_ORIGIN;
    if (url.protocol === 'https:') return process.env.NODE_ENV === 'production' && url.origin !== PUBLIC_MOBILE_ORIGIN ? null : url.origin;
    if (allowLocal && process.env.NODE_ENV !== 'production' && url.protocol === 'http:' && ['localhost','127.0.0.1'].includes(url.hostname)) return url.origin;
  } catch {}
  return null;
}
