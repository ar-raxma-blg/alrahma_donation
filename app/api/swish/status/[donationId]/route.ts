import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/server';
import { swishCommerceReady } from '@/lib/swish-commerce';
import { getPaymentRequest } from '@/lib/swish/client';
import { settlePayment } from '@/lib/swish/confirm';

export const runtime = 'nodejs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Safety net: if the callback never arrives, ask Swish ourselves, at most once per 10 s per payment.
const lastCheck = new Map<string, number>();
const json = (body: object, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

// Public, but only returns a coarse status for an unguessable donation id. No amounts, names or numbers.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ donationId: string }> }) {
  const { donationId } = await params;
  if (!swishCommerceReady() || !UUID.test(donationId)) return json({ error: 'Not found' }, 404);
  const db = supabaseAdmin();
  const { data: payment } = await db.from('swish_payments').select('id, donation_id, status, amount_sek, instruction_id').eq('donation_id', donationId).maybeSingle();
  if (!payment) return json({ error: 'Not found' }, 404);

  let status = payment.status as string;
  if (status === 'pending') {
    const now = Date.now();
    // No age check: it would compare the server clock with the database clock. The throttle is enough.
    if (now - (lastCheck.get(payment.id) ?? 0) > 10_000) {
      lastCheck.set(payment.id, now);
      try {
        const outcome = await settlePayment(db, payment, await getPaymentRequest(payment.instruction_id));
        if (outcome !== 'pending' && outcome !== 'error') status = outcome;
      } catch { /* Swish unreachable: stay pending, the client keeps polling */ }
    }
  }
  return json({ status });
}
