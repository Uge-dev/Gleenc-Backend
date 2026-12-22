# Optional Render Docker test runtime

Only use these files if the existing Render test web service needs a complete
scanner-enabled runtime. A native Node service can retain its current runtime
if it already uses Node 24, production-safe configuration and a working scanner.

Docker build context: repository root.
Dockerfile path: `./deploy/render-test/Dockerfile`.
Docker command: leave blank (the image supplies it).
Health check path: `/api/health`.
Attach a persistent disk at `/var/data` (start with 10 GB); the startup script
requires an actual mount. Keep any existing database or storage mapping intact.
For an already running database, take a backup and do not change its URL without
checking where it points. Use a test database only, never production data.

The scanner and API run together. ClamAV recommends 3–4 GiB RAM for itself;
choose at least 4 GB for initial limited testing and monitor the service.
Plan limits and costs must be reviewed in the Render dashboard first.
The startup script waits for ClamAV, runs the production configuration check,
and supervises the scanner, updater and API. It prevents live payment keys
and automatic WhatsApp messages in this initial test-only configuration.

Configure the values in `render-test.env.example` in Render's Environment tab.
Generate two independent secrets with `openssl rand -hex 32`. Never commit
their values or reuse the production secrets. The existing backend requires
Postgres, Cloudinary and the canonical frontend URL. Use a separate database
and Cloudinary test folder/account. For a Render internal database URL,
the backend's Postgres worker currently enables certificate validation by
default, so verify the connection before deployment; an external TLS URL
with verified hostname is another option. Do not disable SSL for an external URL.
Use the test backend HTTPS origin for AUTH_LINK_ORIGIN after the service
has its real address. Configure a verified Brevo sender for sign-up/password
reset. No auth verification bypass.

Default payment provider is local (payments unavailable in production mode).
For Paystack testing only, use PAYMENT_PROVIDER=paystack, PAYSTACK_MODE=test,
ALLOW_PAYSTACK_TEST_KEYS_IN_PRODUCTION=true, the test secret/public keys,
and PAYSTACK_CALLBACK_URL=https://beta.gleenc.com/payment/callback. Ensure the
callback is actually reachable before testing payments. Do not supply live keys.

This Docker variant has not been built or run on Render from the restricted
local workspace. Validate it in the existing test service, or an isolated
test instance, before using it for user testing.
