import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/server';
import { swishCommerceReady } from '@/lib/swish-commerce';

export const runtime = 'nodejs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const json = (body: object, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

// Public, but only returns a coarse status for an unguessable donation id. No amounts, names or numbers.
// It only reads OUR database. Swish is asked by the callback and by the reconcile cron, never from here,
// so polling donors cannot push us over Swish's rate guidelines.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ donationId: string }> }) {
  const { donationId } = await params;
  if (!swishCommerceReady() || !UUID.test(donationId)) return json({ error: 'Not found' }, 404);
  const { data: payment } = await supabaseAdmin().from('swish_payments').select('status').eq('donation_id', donationId).maybeSingle();
  if (!payment) return json({ error: 'Not found' }, 404);
  return json({ status: payment.status });
}
