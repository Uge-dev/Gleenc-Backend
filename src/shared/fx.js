import { z } from 'zod';
import { db, transaction } from '../db/database.js';
import { HttpError } from '../lib/http-error.js';
import { assertAdmin, audit, now } from './core.js';

const rateSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  ngnPerUsd: z.number().finite().positive().max(1_000_000),
}).strict();

function lagosDay() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

export function publishedRate() {
  const row = db.prepare('SELECT * FROM shared_fx_rates WHERE rate_date=?').get(lagosDay());
  if (!row) return { available: false, date: lagosDay(), ngnPerUsd: null };
  return { available: true, date: row.rate_date, ngnPerUsd: Number(row.ngn_per_usd_micros) / 1_000_000, publishedAt: row.published_at };
}

export function publishRate(adminId, input) {
  assertAdmin(adminId);
  const data = rateSchema.parse(input);
  if (data.date !== lagosDay()) throw new HttpError(422, 'Publish the rate for today in Lagos time.');
  const micros = Math.round(data.ngnPerUsd * 1_000_000);
  if (!Number.isSafeInteger(micros) || micros <= 0) throw new HttpError(422, 'Invalid exchange rate.');
  return transaction(() => {
    db.prepare('INSERT INTO shared_fx_rates(rate_date,ngn_per_usd_micros,published_by,published_at) VALUES(?,?,?,?) ON CONFLICT(rate_date) DO UPDATE SET ngn_per_usd_micros=excluded.ngn_per_usd_micros,published_by=excluded.published_by,published_at=excluded.published_at').run(data.date, micros, adminId, now());
    audit(adminId, 'fx-rate-published', data.date, { ngnPerUsd: data.ngnPerUsd });
    return publishedRate();
  });
}

export function convertMinorUnits(amount, from, to) {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new HttpError(422, 'Invalid amount.');
  if (from === to) return amount;
  if (!['NGN', 'USD'].includes(from) || !['NGN', 'USD'].includes(to)) throw new HttpError(422, 'Unsupported currency.');
  const rate = db.prepare('SELECT ngn_per_usd_micros FROM shared_fx_rates WHERE rate_date=?').get(lagosDay());
  if (!rate) throw new HttpError(503, 'Today’s exchange rate has not been published.');
  const micros = BigInt(rate.ngn_per_usd_micros);
  const result = from === 'USD'
    ? (BigInt(amount) * micros + 999_999n) / 1_000_000n
    : (BigInt(amount) * 1_000_000n + micros - 1n) / micros;
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new HttpError(422, 'Amount is outside supported limits.');
  return Number(result);
}
