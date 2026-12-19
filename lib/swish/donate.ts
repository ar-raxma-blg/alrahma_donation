import { z } from 'zod';
import { SwishError, SWISH_QR_ENDPOINT, type PaymentRequestBody } from './client';
import { newCallbackIdentifier, newPaymentReference, sha256Hex } from './guards';
import { newInstructionId, sanitizeMessage, toSwishAmount } from './utils';
import { normalizeSwedishMobile, PHONE_RATE_LIMITED } from './phone';

// Phase 2: start a donation. The ONLY place a Swish payment request is created, and it is
// called only from the donate button's route handler (never from cron, admin or import code).

const phone = z.string().trim().transform(v => v.replace(/[\s-]/g, '')).pipe(z.string().regex(/^\+?\d{7,15}$/));

// payerPhone makes this an E-commerce request (Swish pushes it to that phone). Accepts 07…, +467… or 467…,
// normalised to 467xxxxxxxx. The Swish MSS test payer (4671234768) is only valid when SWISH_ENV=test; the route enforces that.
const payerPhone = z.string().trim().max(20).transform(v => normalizeSwedishMobile(v, { allowTestAlias: true })).pipe(z.string());

export const donateSchema = z.object({
  // Optional with payerPhone: the destination is then always the homepage collection (al-rahma-main).
  campaignId: z.uuid().optional(),
  payerPhone: payerPhone.optional(),
  amountKr: z.number().int().min(10).max(100_000),
  pledgeInstallmentId: z.uuid().optional(),
  device: z.enum(['mobile', 'desktop']).default('desktop'),
  donorName: z.string().trim().max(80).optional(),
  donorPhone: phone.optional(),
  consentSms: z.boolean().optional(),
  consentShowName: z.boolean().optional(),
  turnstileToken: z.string().max(2048).optional()
}).refine(v => !!v.campaignId || !!v.payerPhone, { message: 'campaignId required', path: ['campaignId'] });
export type DonateInput = z.infer<typeof donateSchema>;

export interface DonateDeps {
  /** Calls public.start_swish_donation with the service role. */
  startRecord(args: Record<string, unknown>): Promise<{ data: { id: string; slug: string } | null; error: { code?: string } | null }>;
  /** Moves a pending transaction to failed with a reason (never shown to donors). */
  markFailed(transactionId: string, reason: string): Promise<void>;
  swish: { createPaymentRequest(id: string, body: PaymentRequestBody): Promise<{ token: string | null }> };
  fetchQr(token: string): Promise<string>;
  config: { env: 'test' | 'production'; payeeAlias: string; callbackBaseUrl: string; callbackPathToken: string };
  siteUrl: string;
  /** E-commerce (Swish Handel). Absent means the feature is off, so payerPhone requests get 404. */
  commerce?: {
    /** campaign_settings.swish_commerce_enabled (the environment flag is checked by the route). */
    enabled(): Promise<boolean>;
    /** id of the al-rahma-main collection, or null. */
    homepageCampaignId(): Promise<string | null>;
    /** HMAC of the payer's number. The number itself is never stored unless SMS consent was given. */
    hashPhone(phone: string): string;
    /** Requests this number started in the last hour. */
    recentAttempts(hash: string): Promise<number>;
    /** True when the MSS test payer is acceptable (SWISH_ENV=test). */
    allowTestAlias: boolean;
    /** Stores the hash on the transaction (payer_phone_hash). */
    markPayer?(transactionId: string, hash: string): Promise<void>;
  };
}

export const PHONE_ATTEMPT_LIMIT = 3;

export type DonateResult =
  | { status: 201; body: { transactionId: string; next: { type: 'app'; url: string } | { type: 'qr'; qrDataUrl: string } | { type: 'phone' } } }
  | { status: 404 | 409 | 422 | 429 | 502 | 503; body: { error: string; message?: string } };

const GENERIC = 'Betalningen kunde inte startas. Försök igen.';
const UNAVAILABLE = 'Swish är tillfälligt överbelastat. Försök igen om en stund.';
const PLACEHOLDER_QR = 'data:image/svg+xml;base64,' + Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300"><rect width="300" height="300" fill="#fff"/><rect x="10" y="10" width="280" height="280" fill="none" stroke="#000" stroke-width="4" stroke-dasharray="12 8"/><text x="150" y="150" text-anchor="middle" font-family="sans-serif" font-size="20">Swish testläge</text></svg>'
).toString('base64');

/** QR for desktop. Plain HTTPS (no mTLS). In MSS the token is not real, so return a placeholder. */
export async function fetchSwishQr(token: string, env: 'test' | 'production', fetchFn: typeof fetch = fetch) {
  if (env === 'test') return PLACEHOLDER_QR;
  const res = await fetchFn(SWISH_QR_ENDPOINT, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, format: 'svg', size: 300 })
  });
  if (!res.ok) throw new Error('QR unavailable');
  return `data:image/svg+xml;base64,${Buffer.from(await res.text()).toString('base64')}`;
}

export async function startDonation(deps: DonateDeps, input: DonateInput, browserSession: string): Promise<DonateResult> {
  // E-commerce: both the database setting and the environment flag (checked by the route) must be on.
  let campaignId = input.campaignId;
  let payerHash: string | null = null;
  if (input.payerPhone) {
    const commerce = deps.commerce;
    if (!commerce || !(await commerce.enabled())) return { status: 404, body: { error: 'not_found' } };
    if (input.payerPhone === '4671234768' && !commerce.allowTestAlias) return { status: 422, body: { error: 'invalid_phone' } };
    campaignId = (await commerce.homepageCampaignId()) ?? undefined;
    if (!campaignId) return { status: 404, body: { error: 'not_found' } };
    payerHash = commerce.hashPhone(input.payerPhone);
    if ((await commerce.recentAttempts(payerHash)) >= PHONE_ATTEMPT_LIMIT) {
      return { status: 429, body: { error: 'phone_rate_limited', message: PHONE_RATE_LIMITED } };
    }
  }
  if (!campaignId) return { status: 422, body: { error: 'invalid' } };

  const instructionId = newInstructionId();
  const callbackIdentifier = newCallbackIdentifier();
  const reference = newPaymentReference();

  // 1. Our record first.
  const { data, error } = await deps.startRecord({
    p_campaign: campaignId, p_amount_sek: input.amountKr, p_installment: input.pledgeInstallmentId ?? null,
    p_browser_hash: sha256Hex(browserSession), p_instruction_id: instructionId, p_callback_hash: sha256Hex(callbackIdentifier),
    p_reference: reference, p_name: input.donorName ?? null,
    // The payer's number is stored in clear text only with SMS consent (the database enforces this too).
    p_phone: input.donorPhone ?? (input.payerPhone && input.consentSms ? input.payerPhone : null),
    p_consent_sms: input.consentSms ?? false, p_consent_name: input.consentShowName ?? false
  });
  if (error || !data) {
    if (error?.code === 'P0409') return { status: 409, body: { error: 'campaign_inactive', message: 'Insamlingen tar inte emot gåvor just nu.' } };
    if (error?.code === 'P0002') return { status: 404, body: { error: 'not_found' } };
    if (error?.code === 'P0422') return { status: 422, body: { error: 'invalid_installment' } };
    if (error?.code === '22023') return { status: 422, body: { error: 'invalid_amount' } };
    return { status: 503, body: { error: 'unavailable', message: GENERIC } };
  }

  // 2. Ask Swish.
  let token: string | null;
  // Record the hash before asking Swish, so a failed request still counts toward the per-number limit.
  if (payerHash) await deps.commerce!.markPayer?.(data.id, payerHash);
  try {
    ({ token } = await deps.swish.createPaymentRequest(instructionId, {
      payeePaymentReference: reference,
      callbackUrl: `${deps.config.callbackBaseUrl}/api/swish/callback/${deps.config.callbackPathToken}`,
      payeeAlias: deps.config.payeeAlias,
      amount: toSwishAmount(input.amountKr),
      currency: 'SEK',
      message: sanitizeMessage(`Gåva ${data.slug}`),
      callbackIdentifier,
      ...(input.payerPhone ? { payerAlias: input.payerPhone } : {})
    }));
  } catch (e) {
    const err = e instanceof SwishError ? e : null;
    await deps.markFailed(data.id, err?.kind === 'unavailable' ? 'swish_unavailable' : err?.errorCodes.join(',') || err?.kind || 'error');
    return err?.kind === 'unavailable'
      ? { status: 503, body: { error: 'swish_unavailable', message: UNAVAILABLE } }
      : { status: 502, body: { error: 'swish_error', message: GENERIC } };
  }
  if (!token && !input.payerPhone) {
    await deps.markFailed(data.id, 'no_token');
    return { status: 502, body: { error: 'swish_error', message: GENERIC } };
  }

  // 3. Hand the donor on. E-commerce: Swish pushes the request to the phone, no token.
  if (input.payerPhone) {
    return { status: 201, body: { transactionId: data.id, next: { type: 'phone' } } };
  }
  const swishToken = token as string; // non-null here: E-commerce returned above, M-commerce has a token
  if (input.device === 'mobile') {
    const back = encodeURIComponent(`${deps.siteUrl}/donera/status/${data.id}`);
    return { status: 201, body: { transactionId: data.id, next: { type: 'app', url: `swish://paymentrequest?token=${encodeURIComponent(swishToken)}&callbackurl=${back}` } } };
  }
  try {
    return { status: 201, body: { transactionId: data.id, next: { type: 'qr', qrDataUrl: await deps.fetchQr(swishToken) } } };
  } catch {
    await deps.markFailed(data.id, 'qr_unavailable');
    return { status: 502, body: { error: 'swish_error', message: GENERIC } };
  }
}
