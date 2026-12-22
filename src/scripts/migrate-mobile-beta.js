import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import pg from 'pg';
import { parse as parseDotenv } from 'dotenv';
import { encryptMedia, decryptMedia, mediaKey, MAX_PRIVATE_MEDIA_BYTES } from '../shared/media-payload-crypto.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const qi = name => '"' + String(name).replaceAll('"', '""') + '"';
const cloudKinds = new Set(['image', 'video', 'avatar', 'cover', 'review']);
// Security-sensitive or device-specific state is deliberately not replayed.
// Pending gateway state, push jobs and their reservations are not data to send again.
const transient = new Set([
  'sessions', 'password_reset_tokens', 'email_verification_codes', 'email_verification_tokens',
  'login_attempts', 'shared_sessions', 'shared_refresh_history', 'shared_identity_challenges',
  'shared_google_flows', 'shared_download_tokens', 'shared_push_devices', 'shared_push_jobs',
  'shared_push_receipts', 'shared_phone_checks', 'shared_delivery_response_links',
  'shared_whatsapp_delivery_jobs', 'shared_presence', 'account_location_presence',
  'rider_presence_sessions', 'rider_presence_instances', 'shared_checkouts', 'shared_topups',
  'shared_reservations',
]);
const seedTables = new Set(['restricted_keywords', 'product_category_rules', 'platform_fee_rules', 'package_rules', 'delivery_zones', 'shared_schema_versions']);
// This importer is intentionally for an uncharged test dataset, not a production
// financial ledger migration. If any such record exists, stop and reconcile it.
const financialTables = new Set([
  'orders', 'order_items', 'parent_orders', 'payment_transactions', 'payment_events', 'payouts',
  'settlement_transfers', 'earning_transfers', 'earning_payouts', 'processed_webhook_events',
  'shared_orders', 'shared_order_lines', 'shared_ledger', 'shared_wallet_accounts',
  'shared_transfers', 'shared_refunds', 'shared_payment_recoveries',
]);
class MigrationValidationError extends Error {}
function fail(message) { throw new MigrationValidationError(message); }

function allowedCloudUrl(value, cloudName) {
  try {
    const url = new URL(value), parts = url.pathname.split('/');
    return url.protocol === 'https:' && url.hostname === 'res.cloudinary.com' &&
      !url.username && !url.password && !url.port && !url.search && !url.hash &&
      cloudName && parts[1] === cloudName && ['image', 'video'].includes(parts[2]) &&
      parts[3] === 'upload' && parts.length > 4;
  } catch { return false; }
}

function topoTables(tables, deps) {
  const remaining = new Set(tables), ordered = [];
  while (remaining.size) {
    const ready = [...remaining].filter(t => !(deps.get(t) || []).some(d => d !== t && remaining.has(d)));
    if (!ready.length) fail('Cyclic table dependencies require a migration review.');
    for (const t of ready.sort()) { ordered.push(t); remaining.delete(t); }
  }
  return ordered;
}

function selfOrdered(table, rows, fks) {
  const links = fks.filter(f => f.table === table);
  if (!links.length) return rows;
  const remaining = [...rows], ordered = [];
  while (remaining.length) {
    const index = remaining.findIndex(row => links.every(f => row[f.from] == null ||
      row[f.from] === row[f.to] || !remaining.some(other => other !== row && other[f.to] === row[f.from])
    ));
    if (index < 0) fail('Cyclic self-reference in ' + table);
    ordered.push(...remaining.splice(index, 1));
  }
  return ordered;
}

export function loadSource({ source, mediaRoot, cloudName }) {
  if (!fs.existsSync(source)) fail('SQLite source is missing.');
  const db = new Database(source, { readonly: true, fileMustExist: true });
  try {
    db.pragma('query_only = ON');
    db.exec('BEGIN');
    if (db.pragma('quick_check', { simple: true }) !== 'ok' || db.pragma('foreign_key_check').length) {
      fail('Source database integrity or foreign key check failed.');
    }
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
    const tables = new Map(), keys = new Map(), deps = new Map(), skipped = {}, counts = {};
    for (const table of names) {
      const n = db.prepare('SELECT COUNT(*) n FROM ' + qi(table)).get().n;
      if (!n) continue;
      if (financialTables.has(table)) fail('Financial activity in ' + table + ' requires separate reconciliation.');
      if (transient.has(table)) {
        if (['shared_checkouts', 'shared_topups'].includes(table)) {
          const allowed = table === 'shared_checkouts' ? ['initializing', 'ready', 'failed', 'expired', 'cancelled'] : ['initializing', 'failed'];
          const statuses = db.prepare('SELECT DISTINCT status FROM ' + qi(table)).all();
          if (statuses.some(r => !allowed.includes(r.status))) fail('Unreconciled gateway activity in ' + table + '.');
          // Initializing rows must not contain an issued gateway checkout URL.
          if (db.prepare('SELECT COUNT(*) n FROM ' + qi(table) + " WHERE COALESCE(authorization_url,'')<>'' AND status='initializing'").get().n) fail('Gateway initialization requires reconciliation.');
        }
        skipped[table] = n; continue;
      }
      const rows = db.prepare('SELECT * FROM ' + qi(table)).all();
      const columns = db.pragma('table_info(' + qi(table) + ')');
      const pk = columns.filter(c => c.pk).sort((a,b) => a.pk - b.pk).map(c => c.name);
      const fks = db.pragma('foreign_key_list(' + qi(table) + ')');
      if (fks.some(f => transient.has(f.table) && rows.some(r => r[f.from] != null))) {
        fail('Retained data in ' + table + ' depends on omitted transient records.');
      }
      keys.set(table, pk); deps.set(table, fks.map(f => f.table));
      tables.set(table, selfOrdered(table, rows, fks));
      counts[table] = n;
      for (const row of rows) {
        for (const value of Object.values(row)) {
          if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) fail('Unsafe integer value in ' + table);
          if (Buffer.isBuffer(value)) fail('Unexpected binary column in ' + table);
        }
      }
    }
    // A migration that does not include accounts and core shared data is almost
    // certainly pointed at the wrong database.
    if (!counts.users || !counts.shared_products || !counts.shared_media) fail('Expected local mobile test data is missing.');
    const privateFiles = [], mediaDir = fs.realpathSync(mediaRoot);
    let publicCount = 0;
    for (const row of tables.get('shared_media')) {
      const filename = fs.realpathSync(row.private_path);
      const stat = fs.statSync(filename);
      if (!filename.startsWith(mediaDir + path.sep) || !stat.isFile() || stat.size !== row.bytes || row.scan_status !== 'clean') {
        fail('Missing, unscanned or invalid source media.');
      }
      if (row.public_url) {
        if (!cloudKinds.has(row.kind) || !allowedCloudUrl(row.public_url, cloudName)) {
          fail('A public media reference is not an approved URL in the configured Cloudinary account.');
        }
        publicCount++;
      } else {
        if (row.bytes > MAX_PRIVATE_MEDIA_BYTES) fail('A private file exceeds the hosted size limit.');
        const buffer = fs.readFileSync(filename);
        if (buffer.length !== row.bytes) fail('Private media size changed during source snapshot.');
        privateFiles.push({ id: row.id, buffer });
      }
      // Never put Mac-specific paths into the hosted database.
      row.private_path = '';
    }
    for (const row of tables.get('users')) {
      // The password hash and existing email verification are retained, but do not
      // carry a stale local rate-limit lock or login counter into the new service.
      if ('failed_login_count' in row) row.failed_login_count = 0;
      if ('locked_until' in row) row.locked_until = null;
    }
    return {
      tables, keys, order: topoTables([...tables.keys()], deps), privateFiles,
      report: { tables: counts, omittedTransientRows: skipped, publicMedia: publicCount,
        privateMedia: privateFiles.length, privateBytes: privateFiles.reduce((sum, f) => sum + f.buffer.length, 0) },
    };
  } finally { db.close(); }
}

export async function importPrepared(client, plan, key) {
  const q = (sql, params = []) => client.query(sql, params);
  await q('BEGIN');
  let currentTable = 'schema check';
  try {
    const actual = await q("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'");
    const actualNames = new Set(actual.rows.map(r => r.table_name));
    for (const table of actualNames) {
      const n = Number((await q('SELECT COUNT(*) n FROM ' + qi(table))).rows[0].n);
      if (n && !seedTables.has(table)) fail('Destination is not empty: ' + table);
    }
    for (const table of plan.order) {
      currentTable = table;
      if (!actualNames.has(table)) fail('Target schema is missing ' + table);
      let columns = Object.keys(plan.tables.get(table)[0]);
      const dest = new Set((await q("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1", [table])).rows.map(r => r.column_name));
      // Historic SQLite schema has an unused products.colors column. Only
      // omit it when every value is the known empty-array default.
      if (table === 'products' && !dest.has('colors') && columns.includes('colors') &&
          plan.tables.get(table).every(r => r.colors === '[]')) columns = columns.filter(c => c !== 'colors');
      if (columns.some(c => !dest.has(c))) fail('Target schema has missing columns in ' + table + ': ' + columns.filter(c => !dest.has(c)).join(', '));
      const keys = plan.keys.get(table);
      let sql = 'INSERT INTO ' + qi(table) + '(' + columns.map(qi).join(',') + ') VALUES(' + columns.map((_, i) => '$' + (i+1)).join(',') + ')';
      if (seedTables.has(table)) {
        if (!keys.length) fail('Seed table lacks a primary key.');
        const updates = columns.filter(c => !keys.includes(c)).map(c => qi(c) + '=EXCLUDED.' + qi(c));
        sql += ' ON CONFLICT (' + keys.map(qi).join(',') + ') ' + (updates.length ? 'DO UPDATE SET ' + updates.join(',') : 'DO NOTHING');
      }
      for (const row of plan.tables.get(table)) await q(sql, columns.map(c => row[c] ?? null));
      const got = Number((await q('SELECT COUNT(*) n FROM ' + qi(table))).rows[0].n);
      if (got !== plan.report.tables[table]) fail('Row count mismatch in ' + table);
    }
    currentTable = 'shared_media_payloads';
    for (const file of plan.privateFiles) {
      const encrypted = encryptMedia(file.id, file.buffer, key);
      await q('INSERT INTO shared_media_payloads(media_id,iv,tag,ciphertext) VALUES($1,$2,$3,$4)', [file.id, encrypted.iv, encrypted.tag, encrypted.ciphertext]);
      const saved = (await q('SELECT iv,tag,ciphertext FROM shared_media_payloads WHERE media_id=$1', [file.id])).rows[0];
      if (!decryptMedia(file.id, saved, key).equals(file.buffer)) fail('Private media round-trip check failed.');
    }
    if (Number((await q('SELECT COUNT(*) n FROM shared_media_payloads')).rows[0].n) !== plan.privateFiles.length) fail('Private media count mismatch.');
    await q('COMMIT');
  } catch (error) {
    try { await q('ROLLBACK'); } catch {}
    // Database errors may contain private values in detail. Do not log them.
    const safe = new Error('Migration rolled back at ' + currentTable + (error.code ? ' (SQLSTATE ' + error.code + ')' : '') + '.');
    safe.cause = error;
    throw safe;
  }
}

export async function initializeSchema(expectedUrl = process.env.DATABASE_URL) {
  // dotenv's environment-variable options are strings: even "false" is truthy.
  // Validate the selected provider and URL BEFORE importing the database module,
  // which performs schema writes on import.
  const { env } = await import('../config/env.js');
  if (env.databaseProvider !== 'postgres' || !expectedUrl || env.databaseUrl !== expectedUrl) {
    fail('Schema initialization blocked: backend did not select the verified PostgreSQL destination.');
  }
  const { db } = await import('../db/database.js');
  try {
    // Import the actual Express application to run all automatic schema migrations.
    await import('../app.js');
  } catch (error) {
    await db.close(); throw error;
  }
  return db;
}

async function main() {
  const args = process.argv.slice(2);
  const value = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i+1]; };
  const apply = args.includes('--apply');
  const source = path.resolve(value('--source') || path.join(root, 'data/mobile-test.sqlite'));
  const mediaRoot = path.resolve(value('--media-root') || path.join(root, 'data/mobile-test-private'));
  const localEnv = fs.existsSync(path.join(root, '.env')) ? parseDotenv(fs.readFileSync(path.join(root, '.env'))) : {};
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME || localEnv.CLOUDINARY_CLOUD_NAME;
  const plan = loadSource({ source, mediaRoot, cloudName });
  console.log(JSON.stringify(plan.report, null, 2));
  if (!apply) { console.log('DRY RUN COMPLETE — no destination contacted or written.'); return; }
  const key = mediaKey();
  const targetName = value('--target-db'), targetUrl = process.env.GLEENC_MIGRATION_DATABASE_URL;
  if (!targetUrl || !/^gleenc_mobile_beta_[a-z0-9_]+$/.test(targetName || '')) fail('Use a new isolated database named gleenc_mobile_beta_<suffix>. Supply its URL through GLEENC_MIGRATION_DATABASE_URL.');
  const url = new URL(targetUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || decodeURIComponent(url.pathname.slice(1)) !== targetName ||
      !url.hostname || !url.username || url.searchParams.get('sslmode') === 'disable') fail('Target URL must match the new database name and use TLS.');
  // TLS verification cannot be disabled, even if an older local environment
  // previously set PGSSL_REJECT_UNAUTHORIZED=false.
  url.searchParams.set('sslmode', 'verify-full');
  const client = new pg.Client({ connectionString: url.href, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 20000 });
  await client.connect();
  try {
    const identity = await client.query('SELECT current_database() AS name');
    if (identity.rows[0].name !== targetName) fail('Connected to an unexpected database.');
    const exists = await client.query("SELECT 1 FROM information_schema.tables WHERE table_schema='public' LIMIT 1");
    if (exists.rows.length) fail('Destination is not an empty database. Never reuse the existing hosted database.');
    // Use the real backend schema initialization against this verified, new DB.
    Object.assign(process.env, {
      DATABASE_PROVIDER: 'postgres', DATABASE_URL: url.href, NODE_ENV: 'development',
      PGSSL_REJECT_UNAUTHORIZED: 'true', DOTENV_CONFIG_OVERRIDE: '',
      PAYMENT_PROVIDER: 'local', STORAGE_PROVIDER: 'local',
    });
    const schema = await initializeSchema(url.href);
    await schema.close();
    const schemaCheck = await client.query("SELECT to_regclass('public.delivery_zones') IS NOT NULL AS initialized");
    if (!schemaCheck.rows[0]?.initialized) fail('Target schema was not initialized; migration blocked.');
    console.log('SCHEMA VERIFIED — isolated PostgreSQL destination initialized.');
    await importPrepared(client, plan, key);
    console.log('IMPORT VERIFIED. New database is ready for staging checks; Render has not been switched.');
  } finally { await client.end(); }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    // Never print URLs, row values, SQL details or encryption keys.
    const message = error.cause || error instanceof MigrationValidationError ? error.message : 'Migration stopped. Check the source, new database name, TLS and configuration.';
    console.error(message);
    process.exitCode = 1;
  });
}
