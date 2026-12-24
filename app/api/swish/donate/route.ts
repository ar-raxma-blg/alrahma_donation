import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/server';
import { swishCommerceReady, logSwishConfigIssues } from '@/lib/swish-commerce';
import { swishProductionBlock } from '@/lib/swish/guard';
import { createPaymentRequest, SwishError } from '@/lib/swish/client';
import { newInstructionId, newPayeeReference, normalizeMobile, sanitizeMessage, sha256, toSwishAmount } from '@/lib/swish/utils';
import { logSwishFailure } from '@/lib/swish/diagnostics';
import { mcommerceResponse } from '@/lib/swish/mcommerce';
import { createLimiter, IP_MAX, IP_WINDOW_MS, newSessionCookie, readSession, SESSION_COOKIE, SESSION_MAX_STARTS, SESSION_WINDOW_MS, sessionCookieOptions, sessionHash } from '@/lib/swish/session';
import crypto from 'crypto';

export const runtime = 'nodejs';

const schema = z.object({
  amountKr: z.number().int('Ange hela kronor.').min(10, 'Lägsta belopp är 10 kr.').max(100000, 'Högsta belopp är 100 000 kr.'),
  // 'mcommerce' = app switch on the donor's phone (no number); anything else = e-commerce, the donor types a number.
  flow: z.enum(['mcommerce', 'ecommerce']).optional(),
  payerPhone: z.string().trim().max(20).optional(),
  donorName: z.string().trim().max(60).optional(),
  showName: z.boolean().optional()
});

// Per-IP limit: 100 per 10 min (shared Wi-Fi at events), best effort per server instance. The real per-person limits are
// per phone number (e-commerce) and per signed session cookie (M-commerce, counted in the database).
const limited = createLimiter();
const refuse = (scope: 'ip' | 'session' | 'phone') => { console.error('[swish] create refused', { reason: 'rate_limited', scope }); return fail('För många försök. Vänta en stund.', 429); };

const fail = (error: string, status: number) => NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(req: NextRequest) {
  // Both the environment flag AND the admin toggle must be on.
  if (!swishCommerceReady()) { console.error('[swish] create refused', { reason: 'INTEGRATION_SWISH_COMMERCE is not true' }); return fail('Not found', 404); }
  const db = supabaseAdmin();
  const { data: settings } = await db.from('campaign_settings').select('swish_commerce_enabled, is_live').eq('id', 'main').single();
  if (settings?.swish_commerce_enabled !== true) { console.error('[swish] create refused', { reason: 'swish_commerce_enabled is off in campaign_settings' }); return fail('Not found', 404); }
  if (settings.is_live === false) { console.error('[swish] create refused', { reason: 'campaign is paused (is_live=false)' }); return fail('Insamlingen är pausad just nu.', 409); }

  const origin = req.headers.get('origin');
  if (origin && origin !== req.nextUrl.origin) { console.error('[swish] create refused', { reason: 'origin mismatch', originHost: new URL(origin, 'http://x').host, expectedHost: req.nextUrl.host }); return fail('Ogiltig förfrågan.', 403); }
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  if (limited(`ip:${ip}`, IP_MAX, IP_WINDOW_MS)) return refuse('ip');

  let body; try { body = await req.json(); } catch { console.error('[swish] create refused', { reason: 'invalid JSON body' }); return fail('Ogiltiga uppgifter.', 400); }
  const parsed = schema.safeParse(body);
  if (!parsed.success) { console.error('[swish] create refused', { reason: 'validation failed', field: parsed.error.issues[0].path.join('.'), message: parsed.error.issues[0].message }); return fail(parsed.error.issues[0].message, 400); }
  const { amountKr, flow, payerPhone, donorName, showName } = parsed.data;
  const mcommerce = flow === 'mcommerce';

  if (mcommerce && payerPhone) { console.error('[swish] create refused', { reason: 'mcommerce request carried a phone number' }); return fail('Ogiltiga uppgifter.', 400); }
  // M-commerce has no number to limit on: max 3 started payments per 10 min per signed session cookie.
  // Counted in swish_payments (so it holds across server instances); the hash of the session id is kept in
  // payer_phone_hash, which is null for M-commerce, so no migration is needed.
  let sessionId = mcommerce ? readSession(req.cookies.get(SESSION_COOKIE)?.value) : null;
  const newCookie = mcommerce && !sessionId ? newSessionCookie() : null;
  if (newCookie) sessionId = newCookie.id;
  const sessionKey = sessionId ? sessionHash(sessionId) : null;
  if (mcommerce && sessionKey) {
    const since = new Date(Date.now() - SESSION_WINDOW_MS).toISOString();
    const { count } = await db.from('swish_payments').select('id', { count: 'exact', head: true }).eq('payer_phone_hash', sessionKey).gte('created_at', since);
    if ((count ?? 0) >= SESSION_MAX_STARTS) {
      const res = refuse('session');
      if (newCookie) res.cookies.set(SESSION_COOKIE, newCookie.value, sessionCookieOptions());
      return res;
    }
  }
  // E-commerce (push to a phone) needs the donor's own number. No number and no explicit mcommerce flow is refused.
  let payerAlias: string | undefined, phoneHash: string | null = null;
  if (!mcommerce && !payerPhone) { console.error('[swish] create refused', { reason: 'ecommerce request without a phone number' }); return fail('Ange ett giltigt svenskt mobilnummer.', 400); }
  if (payerPhone) {
    payerAlias = normalizeMobile(payerPhone) ?? undefined;
    if (!payerAlias) { console.error('[swish] create refused', { reason: 'payer phone is not a valid Swedish mobile number' }); return fail('Ange ett giltigt svenskt mobilnummer.', 400); }
    phoneHash = sha256(payerAlias);
    const since = new Date(Date.now() - 3600_000).toISOString();
    const { count } = await db.from('swish_payments').select('id', { count: 'exact', head: true }).eq('payer_phone_hash', phoneHash).neq('status', 'failed').gte('created_at', since);
    if ((count ?? 0) >= 3) return refuse('phone');
  }

  const alias = process.env.SWISH_PAYEE_ALIAS;
  const pathToken = process.env.SWISH_CALLBACK_PATH_TOKEN;
  const baseUrl = (process.env.CALLBACK_BASE_URL || process.env.NEXT_PUBLIC_SITE_URL || req.nextUrl.origin).replace(/\/$/, '');
  logSwishConfigIssues(baseUrl);
  // Before any record or Swish request exists: a real payment on a preview or vercel.app address would be paid but never confirmed.
  const blocked = swishProductionBlock({ SWISH_ENV: process.env.SWISH_ENV, VERCEL_ENV: process.env.VERCEL_ENV }, baseUrl);
  if (blocked) {
    console.error(`[swish] betalning nekad: ${blocked}`);
    return fail('Betalningen kunde inte startas just nu.', 503);
  }
  if (!alias || !pathToken) { console.error('[swish] create refused', { reason: 'not configured', payeeAliasSet: !!alias, callbackPathTokenSet: !!pathToken }); return fail('Swish är inte konfigurerat.', 503); }

  // 1. Our records first. The donation stays 'pending' until the callback confirms it.
  // First name only, shown in the public feed when the donor typed one. Never the phone number.
  const firstName = (donorName ?? '').split(/\s+/)[0]?.slice(0, 30) ?? '';
  const named = showName === true && firstName.length > 0;
  const displayName = named ? firstName : 'Anonym givare';
  const { data: donation, error: dErr } = await db.from('donations').insert({
    display_name: displayName, amount_sek: amountKr, method: 'swish', status: 'pending', is_anonymous: !named
  }).select('id').single();
  if (dErr || !donation) { console.error('[swish] create failed', { reason: 'could not insert donation', dbCode: dErr?.code, dbMessage: dErr?.message }); return fail('Kunde inte starta betalningen. Försök igen.', 503); }

  const instructionId = newInstructionId();
  const callbackIdentifier = crypto.randomBytes(16).toString('hex').toUpperCase();
  const reference = newPayeeReference();
  const { data: payment, error: pErr } = await db.from('swish_payments').insert({
    donation_id: donation.id, instruction_id: instructionId, payee_reference: reference,
    callback_id_hash: sha256(callbackIdentifier), payer_phone_hash: phoneHash ?? sessionKey, amount_sek: amountKr
  }).select('id').single();
  if (pErr || !payment) {
    console.error('[swish] create failed', { reason: 'could not insert swish_payments', dbCode: pErr?.code, dbMessage: pErr?.message });
    await db.from('donations').update({ status: 'rejected' }).eq('id', donation.id);
    return fail('Kunde inte starta betalningen. Försök igen.', 503);
  }

  // 2. Ask Swish.
  try {
    const { token } = await createPaymentRequest(instructionId, {
      payeePaymentReference: reference,
      callbackUrl: `${baseUrl}/api/swish/callback/${pathToken}`,
      callbackIdentifier, payeeAlias: alias, amount: toSwishAmount(amountKr), currency: 'SEK',
      message: sanitizeMessage('Gåva Al-Rahma'), ...(payerAlias ? { payerAlias } : {})
    });
    if (payerAlias) return NextResponse.json({ id: donation.id, donationId: donation.id, next: { type: 'phone' } }, { headers: { 'Cache-Control': 'no-store' } });
    // The token is only ever returned to the donor's browser. It is never logged or stored.
    if (!token) throw new SwishError(0, 'NO_TOKEN');
    const ok = NextResponse.json(mcommerceResponse(donation.id, token), { headers: { 'Cache-Control': 'no-store' } });
    if (newCookie) ok.cookies.set(SESSION_COOKIE, newCookie.value, sessionCookieOptions());
    return ok;
  } catch (e) {
    logSwishFailure({ err: e, callbackUrl: `${baseUrl}/api/swish/callback/[token]`, payerAlias });
    const code = e instanceof SwishError ? e.errorCode ?? String(e.status) : 'UNKNOWN';
    await db.from('swish_payments').update({ status: 'failed', error_code: code, updated_at: new Date().toISOString() }).eq('id', payment.id);
    await db.from('donations').update({ status: 'rejected' }).eq('id', donation.id);
    const unavailable = e instanceof SwishError && (e.status >= 500 || e.status === 0);
    return fail(unavailable ? 'Swish är tillfälligt överbelastat. Försök igen om en stund.' : 'Betalningen kunde inte startas.', unavailable ? 503 : 502);
  }
}
