# GleencIt staff operations

After deploying the backend, open `https://gleank.onrender.com/api/v2/admin/operations/page`.
Sign in using an existing, active, verified administrator account. This is a browser-only staff console; buyers and sellers cannot access it, and it does not require a mobile build.

If the platform does not provide RENDER_EXTERNAL_URL, configure ADMIN_OPERATIONS_ORIGIN to the exact HTTPS origin of the backend (no path, e.g. https://gleank.onrender.com). Form actions refuse missing or different origins. Do not use a wildcard or disable this check. Use the same HTTPS origin for staff sign-in and review.

- Reports: inspect submitted reasons, reported content and associated clean media. Close reports or hide supported public content without deleting the source records. Account and private-message reports can be reviewed and closed, but suspension and private-message deletion are not part of this workflow.
- Disputes: inspect order item, buyer, seller, status and authorized clean evidence. Record rejection or queue a refund using the existing audited refund workflow. A queued refund is not a completed refund. Use the existing delivery follow-up workflow for verified receipt confirmation.
- Listing review: inspect pending listings and associated seller media, then approve or reject. Approval still requires the existing seller-verification and price rules.

Review notes and an explicit confirmation are required. Private evidence is only served for the relevant case and access is audited. Staff should never download evidence onto shared devices.

Test locally:
```sh
node --test test/admin-operations.test.js test/mobile-topup-history.test.js test/mobile-payment-return.test.js test/paystack-mobile-beta.test.js
```

After deployment, manually test staff login and logout, pending and all filters, and a harmless review on an isolated beta fixture. Check that a non-admin account cannot access the queue or evidence. Do not queue a real refund simply to test the console. The existing copyright notice intake is independent of these review queues.
