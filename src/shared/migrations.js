import { migrateSecurityRateLimits } from "../lib/security-rate-limit-store.js";
import { migrateGoogleFlow } from './google-flow.js';
import { migrateVerification } from './verification.js';
import { db, transaction } from "../db/database.js";
// Additive only. Existing production data and web contracts remain intact.
export function migrateShared() {
  migrateSecurityRateLimits(db);
  migrateVerification();
  migrateGoogleFlow();
  transaction(() =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS shared_admin_login_limits (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,failed_count INTEGER NOT NULL,first_failure_at TEXT NOT NULL,locked_until TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS shared_admin_mfa_codes (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,seed_fingerprint TEXT NOT NULL,last_step INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_admin_mfa_sessions (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,seed_fingerprint TEXT NOT NULL,verified_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_admin_bootstrap_runs (email TEXT NOT NULL,request_id TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(email,request_id));
    CREATE TABLE IF NOT EXISTS shared_saved (user_id TEXT NOT NULL REFERENCES users(id),product_id TEXT NOT NULL REFERENCES products(id),created_at TEXT NOT NULL,PRIMARY KEY(user_id,product_id));
    CREATE TABLE IF NOT EXISTS shared_push_devices (token TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),platform TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_push_jobs (id TEXT PRIMARY KEY,notification_id TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'queued',attempts INTEGER NOT NULL DEFAULT 0,available_at TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_push_receipts (id TEXT PRIMARY KEY,token TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_presence (user_id TEXT PRIMARY KEY REFERENCES users(id),seen_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_message_keys (user_id TEXT NOT NULL REFERENCES users(id),request_key TEXT NOT NULL,request_hash TEXT NOT NULL,conversation_id TEXT NOT NULL,message_id TEXT NOT NULL REFERENCES messages(id),PRIMARY KEY(user_id,request_key));
    CREATE TABLE IF NOT EXISTS shared_follows (user_id TEXT NOT NULL REFERENCES users(id), target_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY(user_id,target_id));
    CREATE TABLE IF NOT EXISTS shared_topups (id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),amount_kobo BIGINT NOT NULL,reference TEXT NOT NULL UNIQUE,idempotency_key TEXT NOT NULL,status TEXT NOT NULL,authorization_url TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,UNIQUE(user_id,idempotency_key));
    CREATE TABLE IF NOT EXISTS shared_provider_refund_links (provider_id TEXT PRIMARY KEY,kind TEXT NOT NULL,target_id TEXT NOT NULL,UNIQUE(kind,target_id));
    CREATE TABLE IF NOT EXISTS shared_finance_attempts (kind TEXT NOT NULL,target_id TEXT NOT NULL,last_attempt_at TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,last_error TEXT NOT NULL DEFAULT '',PRIMARY KEY(kind,target_id));
    CREATE TABLE IF NOT EXISTS shared_payout_account_attempts (user_id TEXT PRIMARY KEY REFERENCES users(id),window_at TEXT NOT NULL,attempts INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_payout_account_changes (user_id TEXT PRIMARY KEY REFERENCES users(id),changed_at TEXT NOT NULL,payout_not_before TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_payment_incidents (reference TEXT NOT NULL,kind TEXT NOT NULL,target_id TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(reference,kind));
    CREATE TABLE IF NOT EXISTS shared_wallet_holds (user_id TEXT PRIMARY KEY REFERENCES users(id),reason TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_settings (user_id TEXT PRIMARY KEY REFERENCES users(id),data_json TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE IF NOT EXISTS shared_fx_rates (rate_date TEXT PRIMARY KEY, ngn_per_usd_micros BIGINT NOT NULL CHECK(ngn_per_usd_micros>0), published_by TEXT NOT NULL REFERENCES users(id), published_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_schema_versions (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_sessions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), access_hash TEXT NOT NULL UNIQUE,
      refresh_hash TEXT NOT NULL UNIQUE, access_expires_at TEXT NOT NULL, expires_at TEXT NOT NULL,
      revoked_at TEXT, device_name TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shared_refresh_history (token_hash TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES shared_sessions(id));
    CREATE TABLE IF NOT EXISTS shared_identity_challenges (id TEXT PRIMARY KEY, nonce_hash TEXT NOT NULL, expires_at TEXT NOT NULL, user_id TEXT, used_at TEXT);
    CREATE TABLE IF NOT EXISTS shared_identities (provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id), PRIMARY KEY(provider,subject));
    CREATE TABLE IF NOT EXISTS shared_profiles (user_id TEXT PRIMARY KEY REFERENCES users(id), data_json TEXT NOT NULL DEFAULT '{}', terms_version TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_addresses (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), data_json TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_blocks (user_id TEXT NOT NULL REFERENCES users(id), target_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY(user_id,target_id));
    CREATE TABLE IF NOT EXISTS shared_reports (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), kind TEXT NOT NULL, target_id TEXT NOT NULL, reason TEXT NOT NULL, details TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', resolution TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, UNIQUE(user_id,kind,target_id));
    CREATE TABLE IF NOT EXISTS shared_copyright_notices (id TEXT PRIMARY KEY, claimant_name TEXT NOT NULL, claimant_email TEXT NOT NULL, work_title TEXT NOT NULL, work_details TEXT NOT NULL, target_kind TEXT NOT NULL, target_id TEXT NOT NULL, content_url TEXT NOT NULL, declaration TEXT NOT NULL, signature TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', review_note TEXT NOT NULL DEFAULT '', reviewed_by TEXT, reviewed_at TEXT, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS shared_copyright_notices_status_idx ON shared_copyright_notices(status,created_at);
    CREATE TABLE IF NOT EXISTS shared_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT NOT NULL, target_id TEXT NOT NULL, data_json TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_media (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), kind TEXT NOT NULL, mime_type TEXT NOT NULL, name TEXT NOT NULL, bytes INTEGER NOT NULL, private_path TEXT NOT NULL, public_url TEXT NOT NULL, scan_status TEXT NOT NULL, provenance_json TEXT NOT NULL DEFAULT '{}', access_scope TEXT NOT NULL DEFAULT 'legacy', created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_media_payloads (media_id TEXT PRIMARY KEY REFERENCES shared_media(id) ON DELETE CASCADE, iv TEXT NOT NULL, tag TEXT NOT NULL, ciphertext TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_contacts (owner_id TEXT NOT NULL REFERENCES users(id), contact_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY(owner_id,contact_id));
    CREATE TABLE IF NOT EXISTS shared_story_settings (user_id TEXT PRIMARY KEY REFERENCES users(id), audience TEXT NOT NULL DEFAULT 'everyone', allow_reshare INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_stories (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), media_id TEXT NOT NULL REFERENCES shared_media(id), caption TEXT NOT NULL DEFAULT '', audience TEXT NOT NULL DEFAULT 'everyone', allow_reshare INTEGER NOT NULL DEFAULT 1, reshared_from_id TEXT REFERENCES shared_stories(id), expires_at TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS shared_stories_expiry_idx ON shared_stories(active,expires_at);
    CREATE TABLE IF NOT EXISTS shared_story_likes (story_id TEXT NOT NULL REFERENCES shared_stories(id), user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY(story_id,user_id));
    CREATE TABLE IF NOT EXISTS shared_story_privacy (user_id TEXT PRIMARY KEY REFERENCES users(id), close_friends_json TEXT NOT NULL DEFAULT '[]', hidden_users_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE IF NOT EXISTS shared_story_views (story_id TEXT NOT NULL REFERENCES shared_stories(id), user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY(story_id,user_id));
    CREATE TABLE IF NOT EXISTS shared_social_posts (id TEXT PRIMARY KEY, author_id TEXT NOT NULL REFERENCES users(id), caption TEXT NOT NULL DEFAULT '', hashtags_json TEXT NOT NULL DEFAULT '[]', mentions_json TEXT NOT NULL DEFAULT '[]', collaborators_json TEXT NOT NULL DEFAULT '[]', media_ids_json TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_social_schedules (post_id TEXT PRIMARY KEY REFERENCES shared_social_posts(id), publish_at TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_social_post_keys (author_id TEXT NOT NULL REFERENCES users(id), request_key TEXT NOT NULL, request_json TEXT NOT NULL, post_id TEXT NOT NULL REFERENCES shared_social_posts(id), PRIMARY KEY(author_id,request_key));
    CREATE INDEX IF NOT EXISTS shared_social_schedules_due_idx ON shared_social_schedules(publish_at);
    CREATE INDEX IF NOT EXISTS shared_social_posts_feed_idx ON shared_social_posts(active,created_at);
    CREATE TABLE IF NOT EXISTS shared_social_likes (post_id TEXT NOT NULL REFERENCES shared_social_posts(id), user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY(post_id,user_id));
    CREATE TABLE IF NOT EXISTS shared_social_shares (post_id TEXT NOT NULL REFERENCES shared_social_posts(id),user_id TEXT NOT NULL REFERENCES users(id),day TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(post_id,user_id,day));
    CREATE TABLE IF NOT EXISTS shared_social_saved (post_id TEXT NOT NULL REFERENCES shared_social_posts(id), user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY(post_id,user_id));
    CREATE INDEX IF NOT EXISTS shared_social_saved_user_idx ON shared_social_saved(user_id,created_at);
    CREATE TABLE IF NOT EXISTS shared_social_views (post_id TEXT NOT NULL REFERENCES shared_social_posts(id), user_id TEXT NOT NULL REFERENCES users(id), day TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(post_id,user_id,day));
    CREATE INDEX IF NOT EXISTS shared_social_views_post_idx ON shared_social_views(post_id);
    CREATE TABLE IF NOT EXISTS shared_social_comments (id TEXT PRIMARY KEY, post_id TEXT NOT NULL REFERENCES shared_social_posts(id), user_id TEXT NOT NULL REFERENCES users(id), parent_id TEXT REFERENCES shared_social_comments(id), body TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT);
    CREATE INDEX IF NOT EXISTS shared_social_comments_post_idx ON shared_social_comments(post_id,created_at);
    CREATE TABLE IF NOT EXISTS shared_social_comment_likes (comment_id TEXT NOT NULL REFERENCES shared_social_comments(id), user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY(comment_id,user_id));
    CREATE TABLE IF NOT EXISTS shared_catalogue (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), data_json TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_products (product_id TEXT PRIMARY KEY REFERENCES products(id), data_json TEXT NOT NULL, catalogue_id TEXT REFERENCES shared_catalogue(id), version INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'draft', publish_at TEXT, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_product_draft_keys (owner_id TEXT NOT NULL REFERENCES users(id), draft_id TEXT NOT NULL, product_id TEXT NOT NULL REFERENCES products(id), PRIMARY KEY(owner_id,draft_id));
    CREATE TABLE IF NOT EXISTS shared_product_delivery_areas (product_id TEXT NOT NULL REFERENCES products(id), country TEXT NOT NULL, state TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT '', delivery_fee_kobo BIGINT NOT NULL DEFAULT 0, created_at TEXT NOT NULL, PRIMARY KEY(product_id,country,state,city));
    CREATE TABLE IF NOT EXISTS shared_posts (id TEXT PRIMARY KEY, product_id TEXT NOT NULL REFERENCES products(id), author_id TEXT NOT NULL REFERENCES users(id), original_id TEXT, markup_bps INTEGER NOT NULL DEFAULT 0 CHECK(markup_bps BETWEEN 0 AND 2000), caption TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS shared_feed_idx ON shared_posts(active,created_at,id);
    CREATE TABLE IF NOT EXISTS shared_post_events (post_id TEXT NOT NULL REFERENCES shared_posts(id), user_id TEXT NOT NULL REFERENCES users(id), kind TEXT NOT NULL, day TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(post_id,user_id,kind,day));
    CREATE TABLE IF NOT EXISTS shared_cart (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), product_id TEXT NOT NULL REFERENCES products(id), input_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS shared_cart_owner_idx ON shared_cart(user_id,updated_at);
    CREATE TABLE IF NOT EXISTS shared_offers (id TEXT PRIMARY KEY, buyer_id TEXT NOT NULL REFERENCES users(id), seller_id TEXT NOT NULL REFERENCES users(id), product_id TEXT NOT NULL REFERENCES products(id), input_json TEXT NOT NULL, quoted_json TEXT NOT NULL, discount_bps INTEGER NOT NULL CHECK(discount_bps BETWEEN 0 AND 2000), product_version INTEGER NOT NULL, status TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_checkouts (id TEXT PRIMARY KEY, buyer_id TEXT NOT NULL REFERENCES users(id), idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL, snapshot_json TEXT NOT NULL, total_kobo BIGINT NOT NULL, status TEXT NOT NULL, provider TEXT NOT NULL DEFAULT '', reference TEXT NOT NULL UNIQUE, authorization_url TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(buyer_id,idempotency_key));
    CREATE TABLE IF NOT EXISTS shared_reservations (checkout_id TEXT NOT NULL REFERENCES shared_checkouts(id),product_id TEXT NOT NULL REFERENCES products(id),PRIMARY KEY(checkout_id,product_id));
    CREATE INDEX IF NOT EXISTS shared_reservations_product_idx ON shared_reservations(product_id);
    CREATE TABLE IF NOT EXISTS shared_payment_recoveries (id TEXT PRIMARY KEY,checkout_id TEXT NOT NULL UNIQUE REFERENCES shared_checkouts(id),reference TEXT NOT NULL,amount_kobo BIGINT NOT NULL,provider_id TEXT NOT NULL DEFAULT '',status TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_orders (id TEXT PRIMARY KEY, checkout_id TEXT NOT NULL REFERENCES shared_checkouts(id), buyer_id TEXT NOT NULL REFERENCES users(id), seller_id TEXT NOT NULL REFERENCES users(id), total_kobo BIGINT NOT NULL, delivery_kobo BIGINT NOT NULL, status TEXT NOT NULL, address_json TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(checkout_id,seller_id));
    CREATE TABLE IF NOT EXISTS shared_order_lines (id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES shared_orders(id), product_id TEXT NOT NULL REFERENCES products(id), quantity INTEGER NOT NULL, snapshot_json TEXT NOT NULL, seller_kobo BIGINT NOT NULL, commission_kobo BIGINT NOT NULL, platform_kobo BIGINT NOT NULL, promoter_id TEXT REFERENCES users(id), refund_state TEXT NOT NULL DEFAULT '', eligible_at TEXT, fulfilled_at TEXT);
    CREATE TABLE IF NOT EXISTS shared_packages (id TEXT PRIMARY KEY, line_id TEXT NOT NULL REFERENCES shared_order_lines(id), unit_index INTEGER NOT NULL, code_hash TEXT NOT NULL, code_cipher TEXT NOT NULL, pin_hash TEXT, pin_cipher TEXT, delivery_claimed_at TEXT, status TEXT NOT NULL, data_json TEXT NOT NULL DEFAULT '{}', failures INTEGER NOT NULL DEFAULT 0, locked_until TEXT, confirmed_by TEXT REFERENCES users(id), confirmed_at TEXT, UNIQUE(line_id,unit_index));
    CREATE TABLE IF NOT EXISTS shared_delivery_evidence (media_id TEXT PRIMARY KEY REFERENCES shared_media(id),package_id TEXT NOT NULL REFERENCES shared_packages(id),stage TEXT NOT NULL,evidence_type TEXT NOT NULL,submitted_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS shared_delivery_evidence_package_idx ON shared_delivery_evidence(package_id,submitted_at);
    CREATE TABLE IF NOT EXISTS shared_order_bundles (order_id TEXT PRIMARY KEY REFERENCES shared_orders(id), code_hash TEXT NOT NULL, code_cipher TEXT NOT NULL, created_at TEXT NOT NULL, confirmed_at TEXT, failures INTEGER NOT NULL DEFAULT 0, locked_until TEXT);
    CREATE TABLE IF NOT EXISTS shared_whatsapp_delivery_jobs (package_id TEXT PRIMARY KEY REFERENCES shared_packages(id),order_id TEXT NOT NULL REFERENCES shared_orders(id),status TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,provider_message_id TEXT,error_code TEXT);
    CREATE INDEX IF NOT EXISTS shared_whatsapp_delivery_pending ON shared_whatsapp_delivery_jobs(status,created_at);
    CREATE TABLE IF NOT EXISTS shared_delivery_response_links (token_hash TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES shared_orders(id), package_id TEXT NOT NULL REFERENCES shared_packages(id), buyer_id TEXT NOT NULL REFERENCES users(id), phone TEXT NOT NULL, issued_at TEXT NOT NULL, expires_at TEXT NOT NULL, code_sent_at TEXT, verification_sid TEXT, attempts INTEGER NOT NULL DEFAULT 0, used_at TEXT, result TEXT);
    CREATE INDEX IF NOT EXISTS shared_delivery_response_package ON shared_delivery_response_links(package_id,expires_at);
    CREATE TABLE IF NOT EXISTS shared_wallet_accounts (user_id TEXT PRIMARY KEY REFERENCES users(id), available_kobo BIGINT NOT NULL DEFAULT 0 CHECK(available_kobo>=0), held_kobo BIGINT NOT NULL DEFAULT 0 CHECK(held_kobo>=0));
    CREATE TABLE IF NOT EXISTS shared_ledger (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), event_key TEXT NOT NULL UNIQUE, bucket TEXT NOT NULL, amount_kobo BIGINT NOT NULL, order_line_id TEXT REFERENCES shared_order_lines(id), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_transfers (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), idempotency_key TEXT NOT NULL, amount_kobo BIGINT NOT NULL CHECK(amount_kobo>0), reference TEXT NOT NULL UNIQUE, recipient_code TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(user_id,idempotency_key));
    CREATE TABLE IF NOT EXISTS shared_issues (id TEXT PRIMARY KEY, line_id TEXT NOT NULL REFERENCES shared_order_lines(id), buyer_id TEXT NOT NULL REFERENCES users(id), kind TEXT NOT NULL, reason TEXT NOT NULL, evidence_json TEXT NOT NULL, status TEXT NOT NULL, resolution TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_refunds (id TEXT PRIMARY KEY,issue_id TEXT NOT NULL UNIQUE REFERENCES shared_issues(id),line_id TEXT NOT NULL UNIQUE REFERENCES shared_order_lines(id),status TEXT NOT NULL,provider_id TEXT NOT NULL DEFAULT '',amount_kobo BIGINT NOT NULL DEFAULT 0,delivery_kobo BIGINT NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_seller_liabilities (id TEXT PRIMARY KEY,issue_id TEXT NOT NULL UNIQUE REFERENCES shared_issues(id),line_id TEXT NOT NULL UNIQUE REFERENCES shared_order_lines(id),seller_id TEXT NOT NULL REFERENCES users(id),promoter_id TEXT REFERENCES users(id),seller_kobo BIGINT NOT NULL CHECK(seller_kobo>=0),promoter_kobo BIGINT NOT NULL CHECK(promoter_kobo>=0),delivery_kobo BIGINT NOT NULL CHECK(delivery_kobo>=0),recovered_kobo BIGINT NOT NULL DEFAULT 0 CHECK(recovered_kobo>=0),status TEXT NOT NULL DEFAULT 'open',created_at TEXT NOT NULL,recovered_at TEXT);
    CREATE INDEX IF NOT EXISTS shared_seller_liabilities_status_idx ON shared_seller_liabilities(status,created_at);
    CREATE TABLE IF NOT EXISTS shared_entitlements (id TEXT PRIMARY KEY, line_id TEXT NOT NULL UNIQUE REFERENCES shared_order_lines(id), buyer_id TEXT NOT NULL REFERENCES users(id), file_ids_json TEXT NOT NULL, revoked_at TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_download_tokens (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), entitlement_id TEXT NOT NULL REFERENCES shared_entitlements(id), media_id TEXT NOT NULL REFERENCES shared_media(id), expires_at TEXT NOT NULL, used_at TEXT);
    CREATE TABLE IF NOT EXISTS shared_reviews (id TEXT PRIMARY KEY, line_id TEXT NOT NULL UNIQUE REFERENCES shared_order_lines(id), user_id TEXT NOT NULL REFERENCES users(id), product_id TEXT NOT NULL REFERENCES products(id), rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5), body TEXT NOT NULL, photos_json TEXT NOT NULL, reply TEXT NOT NULL DEFAULT '', deleted_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_review_helpful (review_id TEXT NOT NULL REFERENCES shared_reviews(id), user_id TEXT NOT NULL REFERENCES users(id), PRIMARY KEY(review_id,user_id));
    CREATE TABLE IF NOT EXISTS shared_chat_settings (conversation_id TEXT NOT NULL REFERENCES conversations(id), user_id TEXT NOT NULL REFERENCES users(id), muted INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, cleared_before TEXT NOT NULL DEFAULT '', hidden_at TEXT NOT NULL DEFAULT '', PRIMARY KEY(conversation_id,user_id));
    CREATE TABLE IF NOT EXISTS shared_message_meta (message_id TEXT PRIMARY KEY REFERENCES messages(id), reply_id TEXT REFERENCES messages(id), attachment_id TEXT REFERENCES shared_media(id), duration_ms INTEGER NOT NULL DEFAULT 0, edited_at TEXT, deleted_at TEXT, delivered_at TEXT);
    CREATE TABLE IF NOT EXISTS shared_message_hidden (message_id TEXT NOT NULL REFERENCES messages(id), user_id TEXT NOT NULL REFERENCES users(id), PRIMARY KEY(message_id,user_id));
    CREATE TABLE IF NOT EXISTS shared_message_album_items (message_id TEXT PRIMARY KEY REFERENCES messages(id), album_id TEXT NOT NULL, position INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS shared_message_album_group ON shared_message_album_items(album_id,position);
    CREATE TABLE IF NOT EXISTS shared_message_reactions (message_id TEXT NOT NULL REFERENCES messages(id), user_id TEXT NOT NULL REFERENCES users(id), emoji TEXT NOT NULL, PRIMARY KEY(message_id,user_id));
    CREATE TABLE IF NOT EXISTS shared_notifications (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), kind TEXT NOT NULL, target_id TEXT NOT NULL, actors_json TEXT NOT NULL, data_json TEXT NOT NULL, read_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(user_id,kind,target_id));
    CREATE TABLE IF NOT EXISTS shared_deletion_challenges (
      user_id TEXT PRIMARY KEY REFERENCES users(id), email TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL, requested_at TEXT NOT NULL, window_at TEXT NOT NULL, send_count INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS shared_deletion_requests (user_id TEXT PRIMARY KEY REFERENCES users(id), status TEXT NOT NULL, requested_at TEXT NOT NULL, execute_after TEXT NOT NULL, completed_at TEXT);
    CREATE INDEX IF NOT EXISTS shared_sessions_user_idx ON shared_sessions(user_id,expires_at);
    CREATE INDEX IF NOT EXISTS shared_products_schedule_idx ON shared_products(state,publish_at);
    CREATE INDEX IF NOT EXISTS shared_offers_buyer_idx ON shared_offers(buyer_id,status);
    CREATE INDEX IF NOT EXISTS shared_offers_seller_idx ON shared_offers(seller_id,status);
    CREATE INDEX IF NOT EXISTS shared_orders_buyer_idx ON shared_orders(buyer_id,created_at);
    CREATE INDEX IF NOT EXISTS shared_orders_seller_idx ON shared_orders(seller_id,created_at);
    CREATE INDEX IF NOT EXISTS shared_lines_product_idx ON shared_order_lines(product_id);
    CREATE INDEX IF NOT EXISTS shared_lines_release_idx ON shared_order_lines(eligible_at,refund_state);
    CREATE INDEX IF NOT EXISTS shared_issues_line_idx ON shared_issues(line_id,status);
    CREATE INDEX IF NOT EXISTS shared_ledger_owner_idx ON shared_ledger(user_id,created_at);
    CREATE INDEX IF NOT EXISTS shared_notifications_owner_idx ON shared_notifications(user_id,updated_at);
    CREATE INDEX IF NOT EXISTS shared_checkouts_expiry_idx ON shared_checkouts(status,expires_at);
    CREATE INDEX IF NOT EXISTS shared_push_jobs_pending_idx ON shared_push_jobs(status,available_at);
    INSERT INTO shared_schema_versions(version,applied_at) VALUES(1,'${new Date().toISOString()}') ON CONFLICT(version) DO NOTHING;
  `),
  );
  for (const table of ['shared_checkouts', 'shared_topups']) {
    const fields = db.prepare('PRAGMA table_info(' + table + ')').all().map(row => row.name);
    if (!fields.includes('mobile_return_target')) db.exec("ALTER TABLE " + table + " ADD COLUMN mobile_return_target TEXT NOT NULL DEFAULT ''");
  }
  const columns = db.prepare("PRAGMA table_info(shared_social_posts)").all().map(row => row.name);
  if (!columns.includes('reposted_from_id')) db.exec("ALTER TABLE shared_social_posts ADD COLUMN reposted_from_id TEXT");
  if (!columns.includes('quote_text')) db.exec("ALTER TABLE shared_social_posts ADD COLUMN quote_text TEXT NOT NULL DEFAULT ''");
  if (!db.prepare('PRAGMA table_info(shared_message_meta)').all().some(row => row.name === 'duration_ms')) db.exec('ALTER TABLE shared_message_meta ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0');
  if (!db.prepare('PRAGMA table_info(shared_packages)').all().some(row => row.name === 'pin_hash')) db.exec('ALTER TABLE shared_packages ADD COLUMN pin_hash TEXT');
  if (!db.prepare('PRAGMA table_info(shared_packages)').all().some(row => row.name === 'pin_cipher')) db.exec('ALTER TABLE shared_packages ADD COLUMN pin_cipher TEXT');
  if (!db.prepare('PRAGMA table_info(shared_packages)').all().some(row => row.name === 'delivery_claimed_at')) db.exec('ALTER TABLE shared_packages ADD COLUMN delivery_claimed_at TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS shared_package_claimed_idx ON shared_packages(status,delivery_claimed_at)');
  if (!db.prepare('PRAGMA table_info(shared_chat_settings)').all().some(row => row.name === 'hidden_at')) db.exec("ALTER TABLE shared_chat_settings ADD COLUMN hidden_at TEXT NOT NULL DEFAULT ''");
  if (!db.prepare('PRAGMA table_info(shared_media)').all().some(row => row.name === 'provenance_json')) db.exec("ALTER TABLE shared_media ADD COLUMN provenance_json TEXT NOT NULL DEFAULT '{}'");
  if (!db.prepare('PRAGMA table_info(shared_media)').all().some(row => row.name === 'access_scope')) db.exec("ALTER TABLE shared_media ADD COLUMN access_scope TEXT NOT NULL DEFAULT 'legacy'");
  db.exec('CREATE INDEX IF NOT EXISTS shared_stories_media_idx ON shared_stories(media_id)');
  // Never silently republish historical story assets, even after expiry.
  db.prepare("UPDATE shared_media SET access_scope='legacy_story' WHERE access_scope='legacy' AND EXISTS (SELECT 1 FROM shared_stories s WHERE s.media_id=shared_media.id)").run();

}
