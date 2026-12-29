# Seller verification staff console

Browser-only staff review: /api/v2/admin/operations/verifications (linked from Trust & safety and Finance).
Set ADMIN_OPERATIONS_ORIGIN=https://api.gleenc.com in the existing Render service before choosing this hostname for staff actions; only the configured origin may submit staff decisions. Sign in on that same hostname with the verified admin account. Old mobile clients remain connected through the existing API hostname.

The list displays pending and historical cases (current submitted case for each seller); open one case to review private identity and address/business evidence. The account number is masked; recipient codes and private paths are not exposed. Document downloads and opening a case are audited, and private files are not cached. Approval requires a matching linked payout account, clean case-owned private documents, appropriate previous tier, and explicit manual identity/payout ownership review. Tier 3 reuses the approved Tier 2 identity and requires distinct address or business evidence; an upgrade cannot replace the verified legal name. A changed submission or payout account invalidates the staff form. Request corrections or reject with a seller-visible reason; the existing approved tier is preserved. A matching name is not evidence of authentic identity documents, and automated document verification is not implemented.

The existing core verification review path also enforces the linked matching account and evidence rules. Existing approved tiers are not reset. Mobile sellers are directed to link the payout account after submitting documents. Test-mode bank resolution must actually succeed with the configured test provider; no fabricated approval or balances.

Tests use an isolated database:
```sh
node --test test/admin-verification.test.js test/admin-operations.test.js test/admin-bootstrap-env.test.js test/delivery-evidence.test.js test/finance-settlement.test.js
GLEENC_HTTP_TESTS=true node --test test/admin-verification.test.js
```
