import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/server';
import { swishCommerceReady } from '@/lib/swish-commerce';
import { lostCallbackDeps, statusWithLostCallbackCheck, type StatusRow } from '@/lib/swish/status';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const json = (body: object, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

// Public, but only returns a coarse status for an unguessable donation id. No amounts, names or numbers.
// One query on the common path. A payment that is still pending after 15 s gets at most one Swish GET per 10 s
// (see lib/swish/status.ts), settled through the same function as the callback.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ donationId: string }> }) {
  const { donationId } = await params;
  if (!swishCommerceReady() || !UUID.test(donationId)) return json({ error: 'Not found' }, 404);
  const db = supabaseAdmin();
  const { data: payment } = await db.from('swish_payments').select('id, donation_id, status, amount_sek, error_code, instruction_id, created_at').eq('donation_id', donationId).maybeSingle();
  if (!payment) return json({ error: 'Not found' }, 404);
  return json({ status: await statusWithLostCallbackCheck(payment as StatusRow, lostCallbackDeps(db)) });
}
