# Deployment handoff

This file collects what the board and the deployer need. Sections are added phase by phase.

## Swish Commerce

### Who owns the certificate
**Certificate Point of Contact (CPOC):** _name, phone and email of the board member who receives Swish's certificate mails: to be filled in by the board before go-live._
Swish certificates are valid for **5 years**. The app warns at 90, 30 and 7 days before expiry (server log now, Kopplingar page in a later phase). Put the expiry date in the board calendar.

### Create the production certificate
The private key **must be RSA 4096**, otherwise Swish Certificate Management rejects the request.

```bash
openssl genrsa -out swish-prod.key 4096
openssl req -new -key swish-prod.key -out swish-prod.csr -subj "/CN=Masjid Al Rahma Swish/O=Masjid Al Rahma/C=SE"
```

1. Upload `swish-prod.csr` in Swish Certificate Management.
2. Download the signed PEM certificate.
3. Base64-encode both files (one line, no newlines) and store them as environment variables:
   ```bash
   base64 -i swish-prod.pem | tr -d '\n'   # -> SWISH_CERT_PEM_BASE64
   base64 -i swish-prod.key | tr -d '\n'   # -> SWISH_KEY_PEM_BASE64
   ```
4. Keep `swish-prod.key` out of git (`*.key`, `*.pem`, `*.p12` and `certs/` are ignored) and out of chat and email. Store it in the password manager and in Vercel environment variables only.

### Test against the Swish simulator (MSS)
Use Swish's test certificate (`Swish_Merchant_TestCertificate_1234679304`, passphrase `swish`), payee `1234679304`, `SWISH_ENV=test`, and the Swish TLS root CA in `SWISH_CA_PEM_BASE64`.

```bash
npm run swish:ping   # reads SWISH_* (base64) from .env.local; production needs SWISH_PING_ALLOW_PRODUCTION=true
```
Expected: a Swish HTTP status (for example 404) without a TLS error, which proves mutual TLS works. A TLS or network failure means the certificate, key, passphrase or CA is wrong. Do not paste the output anywhere that could contain secrets.

### Real payments only on the custom domain
**Real Swish payments only on the custom domain. Never on preview or vercel.app. Callbacks must reach the server without login.**
Vercel Deployment Protection answers 401 (login page) to Swish's callback on previews and can do so on `*.vercel.app`, so a
payment is taken but never confirmed. The donate route therefore refuses to create a payment, logs `[swish] betalning nekad: <reason>`
and shows the donor a generic message when:
- `SWISH_ENV=production` and `VERCEL_ENV` is not `production`, or
- `SWISH_ENV=production` and the callback base address (`CALLBACK_BASE_URL`) is a `*.vercel.app` host.

Production: `CALLBACK_BASE_URL=https://donera2.alrahmaborlange.se`. Preview: `SWISH_ENV=test`, the test certificate and a test database.

### Environment variables
See `.env.example` (section "Swish Commerce"). All are validated only when `INTEGRATION_SWISH_COMMERCE=true`; errors name the variable and never print values.

### Schedule the reconcile job (Supabase pg_cron, not Vercel)
We run on Vercel Hobby, which only allows daily crons, so Supabase calls the route every 5 minutes. It re-checks
Swish payments whose callback never arrived (and closes requests still pending after 15 minutes; a late PAID
still wins). Set this up once **per Supabase project**: `donera2` now, and any project where Swish is switched on.
The secret lives in Supabase Vault, never in the repo. `CRON_SECRET` is the same value as in the Vercel environment.

```sql
-- once per project
create extension if not exists pg_cron;
create extension if not exists pg_net;
select vault.create_secret('<CRON_SECRET>', 'cron_secret');

select cron.schedule('swish-reconcile', '*/5 * * * *', $$
  select net.http_get(
    url := 'https://<domain>/api/cron/swish-reconcile',
    headers := jsonb_build_object('Authorization', 'Bearer ' ||
      (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')),
    timeout_milliseconds := 60000);
$$);
```
Check: `select * from cron.job_run_details order by start_time desc limit 5;` and the response with
`select status_code, content from net._http_response order by created desc limit 5;` (expect 200).
Stop it with `select cron.unschedule('swish-reconcile');`. If Swish is off the route answers `{"disabled":true}`.

The WhatsApp reminder job (`/api/cron/whatsapp`) is deliberately **not** scheduled: WhatsApp is not used, flags stay false.

### Manual refunds and discrepancies (migration 202612240001)
Refunds are **never** sent to Swish. Staff pay the money back through the bank and then record it: Transaktioner → the payment →
"Registrera manuell återbetalning" (Owner only; date, whole amount, comment; signed; whole gift leaves the total).
"Markera avvikelse" (any admin) is for "Swish says PAID but the money is not on the bank statement": the payment stops counting in
the total until a **different** admin resolves it with a comment (enforced in the database). It also counts as unpaid on a pledge
instalment (`installment_balances`) and in the legacy plan progress and reminders, which keep going until it is resolved. Everything is written to `audit_log`.

Run order on each database (backup first, then `begin; ... commit;`, then `supabase migration repair`):
1. `supabase/migrations/202612240001_manual_refund_and_discrepancy.sql` (safe to run twice; adds columns, four functions, new `campaign_stats` and `check_totals()`; no enum values needed).
2. Only if that database has the wrongly "refunded" 10 kr (Swish ref 9CA525F0…): `scripts/oneoff/2026-12-23-fix-swish-refund.sql`. It stops with an error on a database that does not have the row, and a second run changes nothing.
3. Deploy the app **after** step 1 (the admin pages read the new columns).
4. Check: `select public.check_totals();` shows every `*_diff` = 0.

_The IP-filter rule, renewal steps and the test-to-production checklist are added in later phases._
