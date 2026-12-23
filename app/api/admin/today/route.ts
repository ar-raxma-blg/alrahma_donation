import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { loadTodayPayments } from '@/lib/admin/today';

export const dynamic = 'force-dynamic';

// Polled every 30 s by "Dagens betalningar" on the overview.
export async function GET(req: NextRequest) {
  const guard = await requireAdmin(req);
  if (guard) return guard;
  const data = await loadTodayPayments();
  if (!data) return NextResponse.json({ error: 'Kunde inte läsa dagens betalningar.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });
}
