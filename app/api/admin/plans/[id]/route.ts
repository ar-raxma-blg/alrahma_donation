import { NextRequest, NextResponse } from 'next/server';
import { getAdminUser, requireAdmin } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase/server';
import { writeAudit } from '@/lib/admin/audit';
import { legacyWriteBlocked } from '@/lib/admin/legacy-writes';

// Retired: see lib/admin/legacy-writes.ts.
export async function PATCH(req: NextRequest) {
  const guard = await requireAdmin(req);
  if (guard) return guard;
  return legacyWriteBlocked();
}

// Retired: see lib/admin/legacy-writes.ts.
export async function PUT(req: NextRequest) {
  const guard = await requireAdmin(req);
  if (guard) return guard;
  return legacyWriteBlocked();
}

// Cancelling a legacy-only plan moves no money, so it stays available (reason required, audit-logged).
// Plans that were mirrored into Löften are cancelled there. Editing legacy plans stays blocked.
export async function DELETE(req: NextRequest, { params: paramsPromise }: { params: Promise<{ id: string }> }) {
  const params = await paramsPromise;
  const guard = await requireAdmin(req);
  if (guard) return guard;
  const user = await getAdminUser();
  if (!user) return NextResponse.json({ error: 'Du måste vara inloggad.' }, { status: 401 });
  let body: { reason?: unknown } | null = null;
  try { body = await req.json(); } catch { body = null; }
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500) return NextResponse.json({ error: 'Ange en anledning (minst 3 tecken).' }, { status: 400 });
  const db = supabaseAdmin();
  const { data: mirrored, error: lookupError } = await db.from('pledges').select('id').eq('legacy_plan_id', params.id).maybeSingle();
  if (lookupError) return NextResponse.json({ error: 'Planen kunde inte kontrolleras.' }, { status: 503 });
  if (mirrored) return NextResponse.json({ error: 'Planen finns i Löften. Avbryt löftet där.' }, { status: 409 });
  const { data: plan, error } = await db.from('payment_plans').update({ status: 'cancelled' }).eq('id', params.id).eq('status', 'active').select('id, display_name').maybeSingle();
  if (error) return NextResponse.json({ error: 'Planen kunde inte avbrytas.' }, { status: 500 });
  if (!plan) return NextResponse.json({ error: 'Planen hittades inte eller är redan avslutad.' }, { status: 409 });
  try {
    await writeAudit({ user, action: 'plan.cancel', objectType: 'payment_plan', objectId: plan.id, objectLabel: 'Äldre betalplan avbruten',
      changes: { status: { from: 'active', to: 'cancelled' }, reason: { from: null, to: reason } } });
  } catch {
    // No cancellation without a log entry.
    await db.from('payment_plans').update({ status: 'active' }).eq('id', params.id);
    return NextResponse.json({ error: 'Kunde inte logga ändringen. Planen är inte avbruten.' }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
