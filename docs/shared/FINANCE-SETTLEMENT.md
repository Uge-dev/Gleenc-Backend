# GleencIt settlement and financial reconciliation

Staff dashboard: `https://gleank.onrender.com/api/v2/admin/operations/finance` after deployment. Requires the same verified active admin account and HTTPS origin used by the staff console. The overview reports internal wallet and ledger amounts, not the Paystack settlement-bank balance. Lists show up to 100 records; totals include all records.

## Settlement safeguards

- Available funds and held funds remain part of the existing wallet ledger, in integer kobo. Seller and affiliate releases are paired debit/credit events with unique event keys. A ledger event cannot silently change its original amount, bucket or owner.
- Eligibility requires a paid checkout, receipt confirmation, the persisted hold deadline and the existing minimum policy (one hour for perishables, seven days for general/digital products); an active dispute, refund or financial hold blocks release. Longer persisted deadlines are preserved.
- The worker validates each account's balance against its ledger and verifies the original line-specific sale or affiliate escrow credit. Any mismatch leaves funds untouched and records an exception; other eligible orders continue. Failed settlements retry after five minutes.
- Delivery charges are settled separately after all remaining lines have cleared. A fully refunded order or an already-refunded delivery fee is excluded.
- Outstanding seller liabilities are revisited as funds become available. Existing financial holds remain in force. New withdrawals check ledger consistency before reserving funds. Nothing automatically edits or repairs a mismatched balance.
- Existing pending provider jobs are polled in least-recently-checked order; the staff page lists unresolved refunds, withdrawals, recoveries, liabilities and holds.
- Staff can check an existing provider reference or link a previously submitted refund by Paystack refund ID (never initiate a new transfer from this page). Verification requires the original reference, merchant note (the local refund or recovery ID), currency, payment mode, amount and provider ID. Historic external refunds without that merchant note require separate manual investigation. The Paystack Fetch Refund API may return a numeric transaction ID; the backend fetches that transaction to check its reference. The same provider refund cannot be linked to two obligations. Consult https://paystack.com/docs/api/refund/ and https://paystack.com/docs/api/transaction/.

## Deployment and validation

The two new tables are additive and initialized by the existing startup migration. No existing wallet balance, account or order is overwritten by the migration. When the application worker runs, it processes naturally eligible existing test orders; do not point a test deployment at a live database.

On free Render, scheduled work only executes while the service is awake; it resumes on startup. This is not a guaranteed always-on settlement SLA.

Run:
```sh
node --test test/finance-settlement.test.js test/product-group-labels.test.js test/paystack-mobile-beta.test.js test/admin-operations.test.js test/mobile-topup-history.test.js test/mobile-payment-return.test.js
```

The wallet response now includes an optional earnings breakdown, with pending balances and gross historical sales/affiliate/delivery releases, before subsequent refunds and withdrawals. Do not add released totals to available balance. The updated mobile UI can be checked with the existing development client and Metro; a standalone APK needs a new build to bundle the UI changes. No new native dependency is necessary.

The staff finance console can be used without rebuilding the APK. The tests use an isolated SQLite database and mocked Paystack requests; run hosted beta smoke checks after deployment. No live funds are moved by these tests.
