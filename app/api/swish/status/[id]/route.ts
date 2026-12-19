import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/server';
import { swishEnabled } from '@/lib/swish/config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Read-only status for the donate form's polling. It only reports what the database holds; money is
// confirmed by the Swish callback and the reconcile job (Phase 3/4), never by this route.
// The transaction id is an unguessable uuid and only the state is returned.
const STATE: Record<string, 'pending' | 'paid' | 'cancelled' | 'failed'> = {
  pending_provider: 'pending', confirmed: 'paid', cancelled: 'cancelled', failed: 'failed'
};

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!swishEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  const { data } = await supabaseAdmin().from('transactions').select('status').eq('id', id).eq('method', 'swish').maybeSingle();
  if (!data) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  return NextResponse.json({ status: STATE[data.status as string] ?? 'pending' }, { headers: { 'Cache-Control': 'no-store' } });
}
