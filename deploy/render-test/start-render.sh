#!/usr/bin/env bash
set -Eeuo pipefail

fail() { echo "Gleenc test startup: $*" >&2; exit 1; }

# This image is intended only for the separate test backend, never real money.
[[ "${NODE_ENV:-}" == production ]] || fail 'NODE_ENV=production required.'
[[ "${JWT_SECRET:-}" =~ ^[0-9a-fA-F]{64,}$ ]] || fail 'Generate a separate JWT_SECRET with openssl rand -hex 32.'
[[ "${PACKAGE_LABEL_SECRET:-}" =~ ^[0-9a-fA-F]{64,}$ ]] || fail 'Generate a separate PACKAGE_LABEL_SECRET with openssl rand -hex 32.'
[[ "$JWT_SECRET" != "$PACKAGE_LABEL_SECRET" ]] || fail 'Use different JWT and package label secrets.'
[[ "${FRONTEND_URL:-}" == https://beta.gleenc.com && "${CORS_ORIGINS:-}" == https://beta.gleenc.com ]] || fail 'Use the backend canonical frontend configuration.'
[[ "${DATABASE_PROVIDER:-}" == postgres && -n "${DATABASE_URL:-}" ]] || fail 'Configure the separate test PostgreSQL database.'
[[ "${STORAGE_PROVIDER:-}" == cloudinary && -n "${CLOUDINARY_CLOUD_NAME:-}" && -n "${CLOUDINARY_API_KEY:-}" && -n "${CLOUDINARY_API_SECRET:-}" ]] || fail 'Configure separate Cloudinary test storage.'
[[ "${AUTO_VERIFY_AUTH:-false}" == false ]] || fail 'Email verification must remain enabled.'
[[ "${AUTO_ACTIVATE_SELLER_SUBSCRIPTION:-false}" == false ]] || fail 'Seller subscriptions must not activate automatically.'
[[ "${WHATSAPP_AUTO_DELIVERY_ENABLED:-false}" == false ]] || fail 'Automatic WhatsApp must be disabled for this initial test deployment.'
[[ -z "${FLUTTERWAVE_SECRET_KEY:-}" ]] || fail 'Do not provide a Flutterwave secret in this test service.'
case "${PAYMENT_PROVIDER:-local}" in
  local)
    [[ -z "${PAYSTACK_SECRET_KEY:-}" && -z "${PAYSTACK_PUBLIC_KEY:-}" ]] || fail 'Do not set Paystack keys while payments are disabled.'
    ;;
  paystack)
    [[ "${PAYSTACK_MODE:-}" == test && "${ALLOW_PAYSTACK_TEST_KEYS_IN_PRODUCTION:-}" == true && "${PAYSTACK_SECRET_KEY:-}" == sk_test_* && "${PAYSTACK_PUBLIC_KEY:-}" == pk_test_* ]] || fail 'Only Paystack test keys are permitted.'
    ;;
  *) fail 'Only disabled or Paystack test-mode payments are supported.' ;;
esac
export AUTO_VERIFY_AUTH=false AUTO_ACTIVATE_SELLER_SUBSCRIPTION=false AUTO_APPROVE_USED_LISTINGS=false
export ENABLE_TEST_RIDER_DISPATCH=false AUTO_VERIFY_RIDERS_IN_DEV=false AUTO_SET_RIDERS_ONLINE_IN_DEV=false
export ENABLE_AUTOMATED_DISPATCH=false ENABLE_SELLER_RIDER_MANUAL_ASSIGNMENT=false ENABLE_PAY_AT_DELIVERY=false
export WHATSAPP_AUTO_DELIVERY_ENABLED=false
export CLAMAV_HOST=127.0.0.1 CLAMAV_PORT=3310 CLAMAV_DATABASE_PATH=/var/data/clamav
export SHARED_PRIVATE_STORAGE_PATH=/var/data/private-assets UPLOADS_PATH=/var/data/uploads

# A Render persistent disk must cover this mount; do not fall back to ephemeral storage.
mountpoint -q /var/data || fail 'Attach a persistent disk at /var/data.'
mkdir -p "$CLAMAV_DATABASE_PATH" "$SHARED_PRIVATE_STORAGE_PATH" "$UPLOADS_PATH"
chown clamav:clamav "$CLAMAV_DATABASE_PATH"
chown node:node "$SHARED_PRIVATE_STORAGE_PATH" "$UPLOADS_PATH"
chmod 700 "$SHARED_PRIVATE_STORAGE_PATH"

cat > /tmp/gleenc-clamd.conf <<'CONF'
Foreground yes
User clamav
DatabaseDirectory /var/data/clamav
TCPAddr 127.0.0.1
TCPSocket 3310
StreamMaxLength 256M
MaxFileSize 256M
MaxScanSize 512M
AlertExceedsMax yes
MaxThreads 2
ConcurrentDatabaseReload no
CONF
cat > /tmp/gleenc-freshclam.conf <<'CONF'
Foreground yes
DatabaseOwner clamav
DatabaseDirectory /var/data/clamav
DatabaseMirror database.clamav.net
Checks 12
CONF

# Validate config before downloading signatures or listening publicly.
node src/scripts/production-check.js
if ! compgen -G "$CLAMAV_DATABASE_PATH/main.c[lv]d" >/dev/null ||
   ! compgen -G "$CLAMAV_DATABASE_PATH/daily.c[lv]d" >/dev/null; then
  echo 'Downloading initial ClamAV signatures; this may take several minutes.'
  freshclam --config-file=/tmp/gleenc-freshclam.conf
fi

clamd --config-file=/tmp/gleenc-clamd.conf &
scanner_pid=$!
# Do not accept uploads until the scanner is ready.
ready=false
for attempt in {1..120}; do
  kill -0 "$scanner_pid" 2>/dev/null || fail 'ClamAV exited.'
  if node --input-type=module -e '
    import net from "node:net";
    const s=net.connect(3310,"127.0.0.1",()=>s.write("zPING\0"));
    let reply="";
    s.setTimeout(1000,()=>s.destroy());
    s.on("data",d=>{reply+=d;if(reply.includes("\0"))s.end()});
    s.on("error",()=>process.exit(1));
    s.on("close",()=>process.exit(reply==="PONG\0"?0:1));
  '; then ready=true; break; fi
  sleep 2
done
[[ "$ready" == true ]] || fail 'ClamAV did not become ready.'
printf '\nNotifyClamd /tmp/gleenc-clamd.conf\n' >> /tmp/gleenc-freshclam.conf
freshclam --config-file=/tmp/gleenc-freshclam.conf --daemon &
updater_pid=$!
runuser -u node -- node src/server.js &
api_pid=$!
echo 'Starting Gleenc test backend with its local malware scanner.'

# Render restarts the container if any essential process exits.
trap 'kill "$api_pid" "$scanner_pid" "$updater_pid" 2>/dev/null || true; wait || true' EXIT
trap 'exit 0' TERM INT
wait -n "$api_pid" "$scanner_pid" "$updater_pid"
fail 'An essential service exited; restart required.'
