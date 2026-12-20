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
SWISH_CERT_FILE=cert.pem SWISH_KEY_FILE=key.pem SWISH_CA_FILE=Swish_TLS_RootCA.pem npm run swish:ping
```
Expected: `HTTP 404: mutual TLS works`. A TLS or network failure means the certificate, key, passphrase or CA is wrong. The script prints only the HTTP status.

### Environment variables
See `.env.example` (section "Swish Commerce"). All are validated only when `INTEGRATION_SWISH_COMMERCE=true`; errors name the variable and never print values.

_The IP-filter rule, cron schedule, renewal steps and the test-to-production checklist are added in later phases._

## Swish callback, status checks and reconcile (phases 3-4)
- Migration `202612200002_swish_callback.sql` (run after `202611300001/2`): back up, run in the SQL Editor inside `begin; … commit;` on **both** databases, then `supabase migration repair`.
- Swish calls `POST /api/swish/callback/<SWISH_CALLBACK_PATH_TOKEN>` (HTTPS, port 443). The route checks the path token and the `callbackIdentifier`, then re-fetches the status from Swish before confirming. Check the Vercel log for the one-time line `Swish callback shape: headers=[…] body=[…]` on the first MSS callback to confirm where Swish puts the identifier.
- Safety net: call `GET /api/cron/swish-reconcile` every 5 minutes with `Authorization: Bearer $CRON_SECRET` (Vercel Cron needs a plan that allows 5-minute schedules, otherwise use an external scheduler). It only reads status from Swish, at most 50 per run, 1 s apart.
- **IP filter:** add a Vercel Firewall rule allowing only Swish's published callback IP ranges (from Swish's documentation) for the path `/api/swish/callback/*`.
- Local MSS testing: run a tunnel (`cloudflared tunnel --url http://localhost:3000`) and set `CALLBACK_BASE_URL` to its `https://` URL in `.env.local`.
