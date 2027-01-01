// The API and public mobile entry points share the custom HTTPS origin.
// Recognize the old Render hostname, but never generate it for new mobile URLs.
export const PUBLIC_MOBILE_ORIGIN = 'https://api.gleencit.com';
export const LEGACY_MOBILE_ORIGIN = 'https://api.gleenc.com';
const LEGACY_RENDER = 'https://gleank.onrender.com';
export const isHostedMobileOrigin = origin => [PUBLIC_MOBILE_ORIGIN, LEGACY_MOBILE_ORIGIN, LEGACY_RENDER].includes(origin);
// Keep already-issued forms usable only on these exact, owned API aliases.
// A custom configured origin unrelated to this migration remains single-origin.
export function compatibleBrowserOrigins(origin) {
  if (!origin) return [];
  return isHostedMobileOrigin(origin) ? [...new Set([origin, PUBLIC_MOBILE_ORIGIN, LEGACY_MOBILE_ORIGIN, LEGACY_RENDER])] : [origin];
}
export function mobilePublicOrigin(setting, { allowLocal = false, fallback = true } = {}) {
  try {
    const configured = process.env[setting] || (fallback ? process.env.RENDER_EXTERNAL_URL : '') || (process.env.NODE_ENV === 'production' ? LEGACY_MOBILE_ORIGIN : '');
    const url = new URL(configured);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    // Explicit new URL settings switch issued links; old settings remain a rollback.
    if (url.origin === LEGACY_RENDER) return LEGACY_MOBILE_ORIGIN;
    if (url.protocol === 'https:') return process.env.NODE_ENV === 'production' && !isHostedMobileOrigin(url.origin) ? null : url.origin;
    if (allowLocal && process.env.NODE_ENV !== 'production' && url.protocol === 'http:' && ['localhost','127.0.0.1'].includes(url.hostname)) return url.origin;
  } catch {}
  return null;
}
