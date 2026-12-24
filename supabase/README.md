# Supabase

## What is in this folder

| Path | Purpose |
| --- | --- |
| `setup.sql` | Snapshot for a **new, empty project only**. One transaction containing `schema.sql`, `rls-policies.sql`, `admins.sql` and the early migrations up to `202611160001_invite_channels.sql`. Never run it on a project that already has data; it has already been applied to the live project. |
| `schema.sql` | The original tables (donors, donations, payment_plans, consent_log, campaign_totals, ...). Reference only: already part of `setup.sql`. |
| `rls-policies.sql` | Original Row Level Security policies. Reference only: already part of `setup.sql`. |
| `admins.sql` | The `admins` allow-list table and its policy. Reference only: already part of `setup.sql`. After a user signs up in Supabase Auth, insert their id into `admins`. |
| `migrations/` | Everything **after** `setup.sql`, applied by hand in filename order (see below). Single source of truth for later schema changes. |
| `tests/` | SQL assertions run by `npm test` (`tests/database.cjs`) against an in-memory PostgreSQL (PGlite). They run in rolled-back transactions and never touch a real project. |

## Applying changes

- **New project:** run `setup.sql` once in the SQL Editor, then each file in `migrations/` in filename order.
- **Existing project:** run only the migration files that project has not had yet, in filename order. Back up first, run each inside `begin; ... commit;`, then record it with `supabase migration repair`. Migrations are written to be safe to run twice.
- Do not edit a migration that has been applied; add a new file instead.
- `scripts/apply-sql.cjs` applies `setup.sql` plus every migration to a test database, so the tests exercise the same order.

The production project is not named in this repository; ask the maintainers which project is current. The app needs `SUPABASE_SECRET_KEY` (server-only) in `.env.local`; the publishable key cannot apply SQL or call the privileged functions. Never put the secret in a `NEXT_PUBLIC_` variable.

Deployment steps (env vars, Swish certificate, pg_cron reconcile job, Preview vs Production) are in the root `README.md`.

## Registration, privacy and notification notes

Validation before deployment:
- Submit one-time Swish and bank-transfer pledges and a divisible monthly pledge.
- Confirm each reference is unique, pending pledges do not increase totals, and each submission has three consent log entries.
- Reject fractional amounts and SMS/WhatsApp preferences without a phone.
- With the publishable key, confirm donors and consent logs cannot be read and the registration RPC cannot be called.
- Confirm a donation manually; verify only display fields appear in public_donations.
- Edit, reject and delete confirmed donations; verify campaign_totals stays correct.

The initial schema, registration function and display-name update were applied to the hosted project on 2026-10-11 through the Supabase SQL Editor. Verified: 8 tables have RLS, only service_role can execute registration, and public clients cannot read donation references or donor IDs. The organisation's privacy policy, retention period and contact information still need to be supplied before collecting real donor data.

Display-name update: existing installations must also run migrations/202610100003_display_name.sql. Fresh setup.sql includes it. Anonymous remains the default; entered names and custom names require explicit public-display consent.


## WhatsApp notification preparation

Applied migration `202610110001_notifications.sql`: notification_templates, notification_queue and notification_logs are server-only with RLS. Nine draft templates cover pledge acknowledgement, verified payment confirmation and one reminder in English, Swedish and Arabic.

New eligible pledges and verified payments create queue entries transactionally. WhatsApp opt-in, a phone number, no opt-out and no donor deletion are required. Opt-out cancels queued entries. Repeated confirmation does not duplicate the queue. Existing pledges are not backfilled automatically.

Admin > WhatsApp-aviseringar shows previews and delivery status. Reminder preparation is available to admins and the protected cron endpoint. One-time pledges wait seven days; monthly reminders wait seven days after a configured installment due date. Migrations 004–006 add verified installment recording, explicit first due dates, one reminder per unpaid installment, and pause/opt-out controls. See the handoff for deployment and template approval.

Sending is disabled by default through environment flags. The sender rechecks consent and payment status, claims queued rows, and stores provider message IDs. The signed webhook records delivery separately from provider acceptance. See README.md for the remaining hosting, database, Meta template approval and scheduling steps.

Tests: `supabase/tests/notifications.sql` runs fixture assertions in a rolled-back transaction, without sending messages or retaining test donor data.

## Utskick: SMS, email and WhatsApp

### Delivery webhook setup (developer only)

Apply `202610130002_whatsapp_delivery.sql`. Set `META_APP_SECRET`, `WHATSAPP_WEBHOOK_VERIFY_TOKEN` and `WHATSAPP_PHONE_NUMBER_ID` on the server. Configure Meta with the public HTTPS URL `/api/whatsapp/webhook` and subscribe to `messages`. Localhost is not accessible to Meta. App publishing and Meta's account requirements must be completed for production callbacks.

The endpoint verifies Meta's HMAC signature, filters by the configured sender number ID, and stores only delivery status and provider message IDs. Duplicate events are ignored. The admin sees Swedish delivery labels; credentials and callback configuration are not exposed in the dashboard. A test sender keeps Meta's test identity; use a dedicated, verified mosque number for the Masjid Al Rahma production identity. The automatic queue sender is implemented and remains disabled by default pending approved templates and provider setup. Run `npm test` for isolated database and mocked-provider checks.

Test: `node tests/whatsapp-webhook.cjs` (no messages sent).

Utskick now uses a separate BroadcastPanel, provider adapters in lib/broadcast.ts and shared contact eligibility in lib/communication.ts. Missing provider credentials block sending; there are no simulated successes. Provider acceptance is recorded separately from delivery, which requires future delivery callbacks.

Configure 46elks for SMS and Resend with a verified sender for email using the variables in .env.example. WhatsApp stays disabled unless WHATSAPP_ENABLED=true and its credentials and Graph API version are configured after Meta access is restored.

For WhatsApp broadcasts, import an approved, static Meta template into notification_templates with its exact body, language, provider_name and provider_language; set approval_status=approved only after Meta approval. Variable-based donation templates are handled by the existing pledge queue, not Utskick. The selected template language must match the donor's language. SMS and email use the message composer.

Only opted-in, non-deleted donors are eligible. Phone numbers must include an international country code (for example +46); formatting is normalized. Duplicate contact addresses receive one message per batch. Select at most 50 donors. Use donation updates, not fundraising campaigns: the current form does not collect fundraising consent.

A log is created before sending. Interrupted sends can leave status=sending; inspect provider logs before retrying. No automatic retries are implemented. Test command: node tests/broadcast.cjs (mocked providers; no real messages).
