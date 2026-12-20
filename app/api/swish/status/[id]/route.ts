import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/server';
import { swishEnabled } from '@/lib/swish/config';
import { createRateLimiter } from '@/lib/swish/guards';
import { lazyCheck } from '@/lib/swish/reconcile';
import { createSwishStore } from '@/lib/swish/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Status for the donate form's polling. Money is confirmed by the Swish callback; if it has not arrived,
// this poll may trigger ONE retrieve from Swish, but only when the backoff (10/20/40/80/160 s) says it is due.
// The transaction id is an unguessable uuid and only the state, amount and our reference are returned.
const STATE: Record<string, 'pending' | 'paid' | 'cancelled' | 'failed'> = {
  pending_provider: 'pending', confirmed: 'paid', cancelled: 'cancelled', failed: 'failed'
};
const tooMany = createRateLimiter(60, 60_000);
const columns = 'status, amount_sek, swish_reference, campaigns(slug)';

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!swishEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  if (tooMany(ip)) return NextResponse.json({ error: 'rate_limited' }, { status: 429 });
  const db = supabaseAdmin();
  const read = () => db.from('transactions').select(columns).eq('id', id).eq('method', 'swish').maybeSingle();
  let { data } = await read();
  if (!data) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  if (data.status === 'pending_provider') {
    try {
      if (await lazyCheck(createSwishStore(), id)) ({ data } = await read());
    } catch { /* the poll still answers from the database */ }
  }
  const row = data as unknown as { status: string; amount_sek: number; swish_reference: string | null; campaigns: { slug: string } | { slug: string }[] | null };
  const campaign = Array.isArray(row.campaigns) ? row.campaigns[0] : row.campaigns;
  return NextResponse.json(
    { status: STATE[row.status] ?? 'pending', amountKr: row.amount_sek, reference: row.swish_reference, campaignSlug: campaign?.slug ?? null },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
