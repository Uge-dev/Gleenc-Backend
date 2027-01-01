// Pure policy helpers: never connect to a database or expose configuration values.
export function proxyTrust(config = process.env) {
  const value = config.TRUST_PROXY_HOPS;
  if (value === undefined || value === '') {
    // Render currently terminates HTTPS at its ingress. Preserve the existing
    // hosted behaviour; local direct requests must not trust arbitrary headers.
    return config.RENDER === 'true' || config.NODE_ENV === 'test' ? 1 : false;
  }
  if (value === '0') return false;
  if (value === '1') return 1;
  throw new Error('TRUST_PROXY_HOPS must be 0 or 1. Verify the ingress before enabling it.');
}

export function productionDatabaseSecurity(config = process.env) {
  if (config.NODE_ENV !== 'production') return;
  if (config.NODE_TLS_REJECT_UNAUTHORIZED === '0' ||
      String(config.PGSSL_REJECT_UNAUTHORIZED || '').toLowerCase() === 'false')
    throw new Error('Production TLS certificate verification must remain enabled.');
  if (String(config.DATABASE_PROVIDER || '').toLowerCase() !== 'postgres') return;
  let url;
  try { url = new URL(config.DATABASE_URL); } catch { throw new Error('A valid PostgreSQL URL is required in production.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.pathname.slice(1))
    throw new Error('A valid PostgreSQL URL is required in production.');
  const modes = url.searchParams.getAll('sslmode');
  if (modes.length > 1 || modes.some(mode => !['require','verify-ca','verify-full'].includes(mode)))
    throw new Error('Production DATABASE_URL must use authenticated TLS (prefer sslmode=verify-full).');
  // pg connection-string parameters can override the explicitly supplied SSL configuration.
  for (const [name] of url.searchParams) {
    if (['ssl','sslcert','sslkey','sslrootcert','uselibpqcompat','sslnegotiation'].includes(name.toLowerCase()) ||
        (name.toLowerCase() === 'sslmode' && name !== 'sslmode'))
      throw new Error('Remove TLS override parameters from production DATABASE_URL.');
  }
  if (config.PGSSLMODE && !['require','verify-ca','verify-full'].includes(config.PGSSLMODE))
    throw new Error('Production PGSSLMODE must require authenticated TLS.');
}

export function assertProductionSecurity(config = process.env) {
  proxyTrust(config);
  productionDatabaseSecurity(config);
  if (config.NODE_ENV !== 'production') return;
  if (!config.JWT_SECRET || config.JWT_SECRET.length < 32)
    throw new Error('Production JWT_SECRET must be a strong persistent secret of at least 32 characters.');
  if (['1','true','yes','on'].includes(String(config.AUTO_VERIFY_AUTH || '').toLowerCase()))
    throw new Error('AUTO_VERIFY_AUTH must remain disabled in production.');
}

// Use a parsed URL in production, not substring matching against the password
// or arbitrary query values. Force the exact pg mode after validation.
export function productionPostgresUrl(databaseUrl, config = process.env) {
  productionDatabaseSecurity({...config, DATABASE_PROVIDER:'postgres', DATABASE_URL:databaseUrl});
  const url = new URL(databaseUrl);
  url.searchParams.set('sslmode','verify-full');
  return url.toString();
}
