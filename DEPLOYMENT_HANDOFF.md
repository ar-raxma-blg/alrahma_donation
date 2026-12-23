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

### Environment variables
See `.env.example` (section "Swish Commerce"). All are validated only when `INTEGRATION_SWISH_COMMERCE=true`; errors name the variable and never print values.

_The IP-filter rule, cron schedule, renewal steps and the test-to-production checklist are added in later phases._
