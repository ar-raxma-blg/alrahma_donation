import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase/server';
import { installmentError } from '@/lib/installments';

// KEPT ON PURPOSE (temporary). Plans that already had confirmed legacy payments when the public
// form was mirrored into Löften exist only as legacy plans, so this is the only way to record their
// next instalment. After recording, the idempotent backfill gives the new payment its transaction
// (source 'legacy_backfill') so the public total, which reads transactions, includes it.
// TODO: remove this route once those plans are migrated into Löften (run check:totals first).
export async function POST(req: NextRequest, { params: paramsPromise }: { params: Promise<{ id: string }> }) {
  const params = await paramsPromise;
  const guard = await requireAdmin(req);
  if (guard) return guard;
  let body;
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'Kontrollera betalningsuppgifterna.' }, { status: 400 }); }
  const invalid = installmentError(body);
  if (invalid) return NextResponse.json({ error: invalid }, { status: 400 });
  const db = supabaseAdmin();
  const { data, error } = await db.rpc('record_installment', { plan_id: params.id, amount: body.amountSek, payment_method: body.method, payment_date: body.paidOn, request_key: body.requestId });
  if (error) return NextResponse.json({ error: error.code === 'P0001' ? error.message : 'Betalningen kunde inte registreras. Kontrollera att databasuppdateringen är installerad.' }, { status: error.code === 'P0001' ? 409 : 503 });
  // Best effort: if this fails the payment is still saved and the next run (or check:totals) shows the gap.
  const synced = await db.rpc('backfill_legacy_donations');
  if (synced.error) console.error('Legacy payment recorded but totals backfill failed', synced.error.code);
  return NextResponse.json({ payment: data }, { status: 201 });
}
