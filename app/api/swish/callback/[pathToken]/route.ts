import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { supabaseAdmin } from '@/lib/supabase/server';
import { swishCommerceReady } from '@/lib/swish-commerce';
import { getPaymentRequest } from '@/lib/swish/client';
import { settlePayment } from '@/lib/swish/confirm';
import { sha256 } from '@/lib/swish/utils';

export const runtime = 'nodejs';

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const empty = (status: number) => new NextResponse(null, { status });

// The only thing that confirms money. Swish POSTs here; we verify, then ask Swish for the real status.
export async function POST(req: NextRequest, { params }: { params: Promise<{ pathToken: string }> }) {
  const { pathToken } = await params;
  const expected = process.env.SWISH_CALLBACK_PATH_TOKEN;
  if (!swishCommerceReady() || !expected || !safeEqual(pathToken, expected)) return empty(404);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return empty(400); }
  // Log names only (never values) so we can confirm where Swish puts the identifier.
  console.log('[swish-callback] header names:', [...req.headers.keys()].join(','), '| body keys:', Object.keys(body).join(','));

  const instructionId = typeof body.id === 'string' ? body.id.toUpperCase() : '';
  if (!/^[0-9A-F]{32}$/.test(instructionId)) return empty(400);

  const db = supabaseAdmin();
  const { data: payment } = await db.from('swish_payments').select('id, donation_id, status, amount_sek, error_code, callback_id_hash').eq('instruction_id', instructionId).maybeSingle();
  if (!payment) return empty(404);

  const identifier = (typeof body.callbackIdentifier === 'string' && body.callbackIdentifier)
    || req.headers.get('callbackidentifier') || req.headers.get('callback-identifier') || '';
  if (!identifier || !safeEqual(sha256(identifier.toUpperCase()), payment.callback_id_hash) && !safeEqual(sha256(identifier), payment.callback_id_hash)) {
    console.warn('[swish-callback] identifier missing or mismatch for payment', payment.id);
    return empty(401);
  }

  // Never trust the body's status: ask Swish.
  let real;
  try { real = await getPaymentRequest(instructionId); } catch { return empty(500); } // 500 => Swish retries
  const outcome = await settlePayment(db, payment, real);
  if (outcome === 'error') {
    // An amount mismatch is not retryable (200, flagged in logs); database errors are (500).
    return empty(Number(real.amount) !== payment.amount_sek && real.status === 'PAID' ? 200 : 500);
  }
  return empty(200);
}
