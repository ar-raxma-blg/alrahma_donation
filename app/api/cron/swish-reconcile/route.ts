import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { supabaseAdmin } from '@/lib/supabase/server';
import { swishCommerceReady } from '@/lib/swish-commerce';
import { reconcile, reconcileDeps } from '@/lib/swish/reconcile';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

// Every 5 minutes (Bearer CRON_SECRET): re-checks pending Swish payments whose callback never arrived.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const authorization = req.headers.get('authorization') || '';
  const expected = `Bearer ${secret}`;
  if (!secret || Buffer.byteLength(authorization) !== Buffer.byteLength(expected) || !timingSafeEqual(Buffer.from(authorization), Buffer.from(expected))) return new NextResponse('Forbidden', { status: 403 });
  if (!swishCommerceReady()) return NextResponse.json({ disabled: true });
  try { return NextResponse.json(await reconcile(reconcileDeps(supabaseAdmin()))); }
  catch { return NextResponse.json({ error: 'Swish reconcile failed' }, { status: 503 }); }
}
