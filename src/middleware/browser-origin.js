import { HttpError } from '../lib/http-error.js';

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
export function assertBrowserOrigin(req, allowedOrigins) {
  const origin = req.get('Origin');
  if (typeof origin !== 'string' || !allowedOrigins.has(origin))
    throw new HttpError(403, 'A trusted browser origin is required.');
}

// Apply to legacy cookie-authenticated writes as well as explicitly browser-only
// login/registration. Valid mobile Bearer requests and signed webhooks do not
// authenticate with cookies. Existing narrower staff and v2 rules stay in place.
export function browserOriginGuard({ enabled, allowedOrigins, userOrigins = allowedOrigins, sessionCookieName }) {
  return (req, _res, next) => {
    if (!enabled || safeMethods.has(req.method)) return next();
    const route = String(req.originalUrl || req.path || '').split('?')[0].replace(/\/+$/, '');
    const legacySession = /^\/api\/auth\/(login|register|logout)$/i.test(route);
    const webSession = /^\/api\/v2\/auth\/(login|register|identity)$/i.test(route) && req.body?.client === 'web';
    if (legacySession || webSession) assertBrowserOrigin(req, userOrigins);
    const cookieAuth = !!req.auth && !req.mobileAuth;
    // Legacy logout consumes the cookie itself, even if an Authorization
    // header takes precedence in optionalAuth.
    const cookieLogout = /^\/api\/auth\/logout$/i.test(route) && !!req.cookies?.[sessionCookieName];
    if (cookieAuth || cookieLogout) assertBrowserOrigin(req, allowedOrigins);
    return next();
  };
}
