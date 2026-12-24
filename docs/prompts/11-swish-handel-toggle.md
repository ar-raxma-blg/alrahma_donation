# 11 – Admin toggle "Tillåt Swish Handel": amount + number + Betala med Swish (donera2)

> Paste everything below the line into your AI developer, together with the rules at the top of `README.md`.
> Builds on step 10 (Swish Commerce Phases 1–3). Same code for donera and donera2. No separate branch or clone.

---

## Goal
In the homepage **"Instant Direct Giving"** section, the Swish card can work in one of two ways. An owner chooses which in the admin panel:

| Toggle "Tillåt Swish Handel" | Swish card on the homepage |
|---|---|
| **Av** (default; donera stays like this) | Exactly as today: the uploaded Swish QR image, the Swish number with a "Copy" button, "Scan with the Swish app" |
| **På** (donera2) | A form instead of the QR: **amount (valfri summa)** + **mobile number** + a **"Betala med Swish"** button. The payment is created via the Swish Commerce API and confirmed by the callback. The total and live feed update within seconds |

When the toggle is off, donera must look and work **exactly** as before. Prove it with a test.

## 1. Data: migration (safe to run twice; runs on BOTH databases)
`supabase/migrations/<timestamp>_swish_commerce_toggle.sql`:
```sql
alter table public.campaign_settings
  add column if not exists swish_commerce_enabled boolean not null default false;
```
- Default `false`, so nothing changes on donera.
- `campaign_settings` has **column-level** public grants (`grant select (id, is_live, paused_message, transparency_files) …`). If the public page reads settings with the anon key, add the new column to that grant. If it reads them on the server, no grant is needed. Pick one and document it.
- Changing the value must go through the same audited owner-only save as the rest of the homepage settings (`save_homepage_settings` or a small dedicated RPC). Write `homepage.swish_commerce` to `audit_log` with before/after.

## 2. Admin: the toggle
Place it in the payment and QR section, directly under **"Egna QR-bilder"**:

```
Swish Handel
[ ] Tillåt Swish Handel
    Givare anger valfritt belopp och sitt mobilnummer och betalar direkt med "Betala med Swish".
    Ersätter Swish-QR-koden på hemsidan. Betalningen bekräftas automatiskt och syns direkt i totalen.
```

Rules:
- **Owner only.** Others see it read-only.
- **The checkbox can only be ticked when the server is ready for it.** That means `INTEGRATION_SWISH_COMMERCE=true` and the Swish config validates (certificate present and not expired, payee alias set). Otherwise show it disabled with the reason: *"Swish Handel är inte konfigurerat för den här sajten (certifikat/avtal saknas). Kontakta utvecklaren."* Read this from a server-side status check; never send secrets to the browser.
- Like the QR images, the choice only takes effect after **"Granska och spara"**. The review screen must show: *"Swish: Betala med Swish (Swish Handel)"* or *"Swish: QR-kod"*.
- A confirmation dialog when turning it **on**: *"Hemsidan visar då ett betalformulär i stället för Swish-QR-koden. Swish-numret visas inte längre publikt. Fortsätta?"*

## 3. Public homepage: the Swish card when the toggle is on
```
Swish
Betala direkt med Swish

Belopp (kr)        [  ____  ]    ← whole kronor, 10–100 000, numeric keyboard
Ditt mobilnummer   [ 07_ ___ __ __ ]
                   (Används bara för den här betalningen)

[  Betala med Swish  ]           ← official Swish button style
```
- **Hide the Swish number and the Copy button, and don't render the static Swish QR image.** Swish guidelines say the Commerce (123-) number must not be shown publicly. The PayPal and bank cards are unchanged.
- **Validation:** the amount is a whole number from 10 to 100 000. The number is a Swedish mobile number (`07xxxxxxxx`, `+467xxxxxxxx` or `467xxxxxxxx`), normalised to `467xxxxxxxx`. Error messages are in Swedish, next to the field.
- **After the click:**
  1. Disable the button and show a spinner.
  2. Show the waiting state: *"Öppna Swish-appen på din telefon och godkänn betalningen på {belopp} kr."*
  3. Poll the status (step 10 Phase 4).
  4. Show the result:
     - **paid:** "Tack! Jazāk Allāhu khayran"
     - **cancelled or expired (~3 min):** "Betalningen avbröts", plus a "Försök igen" button
     - **failed:** "Betalningen gick inte igenom"
- **Mobile shortcut (recommended):** on a phone, also show the link *"Swisha från den här telefonen"*. It uses the existing M-commerce app switch (`swish://paymentrequest?token=…`), so the number isn't needed.
- **Optional first name** with the checkbox "Visa mitt förnamn på sidan" (unticked by default), same rules as step 10.

## 4. Server: E-commerce payment request
Extend `POST /api/swish/donate` (Phase 2) with `payerPhone`:
- **With `payerPhone`:** an E-commerce request, `PUT /v2/paymentrequests/{id}` with `payerAlias = 467…`. Swish then pushes the request to that phone. There's no token, and the response is `next: { type: 'phone' }`.
- **Without `payerPhone`:** the existing M-commerce flow (app switch or QR).
- **Refuse with 404** when `swish_commerce_enabled = false` for this site, even if the environment flag is on. The database setting and the environment flag must **both** be true.
- **Destination campaign:** `al-rahma-main` (accepts donations, not listed). Paused or ended campaigns, and a paused homepage, return 409.

**Swish rules for E-commerce ("no unwanted payment requests"):**
- Only from a real click on the button, with bot protection (Turnstile) on.
- **Rate-limit per phone number:** at most 3 requests per number per hour, plus the existing 10 per minute per IP. If exceeded: *"För många försök med det här numret. Vänta en stund."*
- One open request per browser session (as in Phase 2).
- Never create requests from cron jobs, reminders, admin actions or imports.

**Privacy:**
- The phone number is used for this request only. Store it on the transaction **hashed**, for rate limiting and support. Store it in clear text **only** if the donor ticked SMS consent (Phase 2 rule).
- Never log it in clear text.
- The live feed shows the first name only with consent, otherwise "Anonym givare".

## 5. Confirming the payment
Use the existing Phase 3 callback, unchanged:
- Verify with a GET to Swish over mTLS.
- Keep it idempotent with the unique `provider_payments` insert.
- A late PAID wins.
- A confirmed payment counts in `homepage_totals` and shows in the live feed.

**Toggling it on in production requires Phase 3 (callback) and Phase 4 (status and reconcile cron) to be live.** Without them, payments would never be confirmed.

## Tests (required)
- Toggle **off**: the homepage renders exactly as today (snapshot or DOM test), and `POST /api/swish/donate` with `payerPhone` returns 404.
- Toggle **on**: the form renders, the 123-number and the static Swish QR are **not** in the HTML (grep the rendered page), and PayPal and bank are unchanged.
- Validation: amounts of 9, 100 001 and 10.5 are rejected; the number formats `0701234567`, `+46701234567` and `46701234567` all become `46701234567`; a non-mobile number is rejected.
- E-commerce request: the body contains `payerAlias`, `next.type === 'phone'`, and the transaction is `pending_provider`.
- Rate limit: the 4th request for the same number within an hour gets 429.
- The admin toggle is owner-only (403 for others), is disabled when the Swish config is missing, and writes to `audit_log`.
- MSS: test payer alias `4671234768` → callback → confirmed → the total rises by exactly the amount, once.
- `check:totals` stays at 0 differences after a test payment.

## Rollout
1. Migration on **both** databases (backup → SQL Editor with `begin; … commit;` → `supabase migration repair`).
2. Merge (toggle off everywhere; donera unchanged).
3. donera2 Vercel: `INTEGRATION_SWISH_COMMERCE=true`, plus donera2's own Swish Handel certificate, payee alias and the Turnstile keys.
4. Admin on donera2 → tick **Tillåt Swish Handel** → Granska och spara.
5. One real 10 kr payment → appears in the total and the live feed → refund it.

## Never
- Never show the Swish Commerce (123-) number publicly while the toggle is on.
- Never send a payment request to a number the donor didn't type themselves.
- Never turn it on in production before the callback (Phase 3) is live.