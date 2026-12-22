import crypto from 'node:crypto';
import { db } from '../db/database.js';
import { env } from '../config/env.js';
import { id, hash, parse, now, json } from './core.js';

const encryptionKey = () => crypto.createHash('sha256').update((process.env.PACKAGE_LABEL_SECRET || env.jwtSecret) + ':shared-package-v1').digest();

export function encryptLabel(code) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  return Buffer.concat([iv, cipher.update(code), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

export function decryptLabel(value) {
  const bytes = Buffer.from(value, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString();
}
export const hashDeliveryPin = (packageId, pin) => crypto.createHmac('sha256', encryptionKey()).update(packageId + ':' + pin).digest('hex');
function issuePin(packageId) {
  const pin = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  db.prepare('UPDATE shared_packages SET pin_hash=?,pin_cipher=? WHERE id=? AND pin_hash IS NULL').run(hashDeliveryPin(packageId, pin), encryptLabel(pin), packageId);
}

export function createProductLabels(orderId) {
  const orderLines = db.prepare('SELECT * FROM shared_order_lines WHERE order_id=? ORDER BY id').all(orderId);
  const physical = orderLines.filter(line => parse(line.snapshot_json).kind !== 'digital' && !line.refund_state);
  const seen = new Set();
  for (const line of physical) {
    if (seen.has(line.product_id)) continue;
    seen.add(line.product_id);
    const members = orderLines.filter(item => item.product_id === line.product_id);
    if (members.some(item => db.prepare('SELECT id FROM shared_packages WHERE line_id=? LIMIT 1').get(item.id))) continue;
    const code = crypto.randomBytes(16).toString('hex').toUpperCase();
    const packageId = id('package');
    db.prepare('INSERT INTO shared_packages(id,line_id,unit_index,code_hash,code_cipher,status,data_json) VALUES(?,?,?,?,?,?,?)').run(
      packageId, line.id, -1, hash(code), encryptLabel(code), 'prepared', json({ progressStage: 'awaiting_availability', progressEvents: [{ stage: 'awaiting_availability', at: now() }] }),
    );
    issuePin(packageId);
  }
  // One order-level label covers every product group when checkout contains multiple groups.
  const count = db.prepare('SELECT COUNT(*) AS n FROM shared_packages p JOIN shared_order_lines l ON l.id=p.line_id WHERE l.order_id=?').get(orderId);
  if (Number(count.n) > 1 && !db.prepare('SELECT order_id FROM shared_order_bundles WHERE order_id=?').get(orderId)) {
    const code = crypto.randomBytes(16).toString('hex').toUpperCase();
    db.prepare('INSERT INTO shared_order_bundles(order_id,code_hash,code_cipher,created_at) VALUES(?,?,?,?) ON CONFLICT(order_id) DO NOTHING').run(orderId,hash(code),encryptLabel(code),now());
  }
  for (const row of db.prepare('SELECT p.id FROM shared_packages p JOIN shared_order_lines l ON l.id=p.line_id WHERE l.order_id=? AND p.pin_hash IS NULL').all(orderId)) issuePin(row.id);
}
