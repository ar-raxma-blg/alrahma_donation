import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { swishEnabled } from '@/lib/swish/config';
import { reconcileDue } from '@/lib/swish/reconcile';
import { createSwishStore } from '@/lib/swish/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Safety net, every 5 minutes (Bearer CRON_SECRET): retrieves overdue pending payments with the same
// backoff as the status page, at most 50 per run and 1 s apart. It only READS status from Swish; it
// never creates a payment request.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const authorization = req.headers.get('authorization') || '';
  const expected = `Bearer ${secret}`;
  if (!secret || Buffer.byteLength(authorization) !== Buffer.byteLength(expected) || !timingSafeEqual(Buffer.from(authorization), Buffer.from(expected))) return new NextResponse('Forbidden', { status: 403 });
  if (!swishEnabled()) return NextResponse.json({ disabled: true });
  try { return NextResponse.json(await reconcileDue(createSwishStore())); }
  catch { return NextResponse.json({ error: 'Reconcile failed' }, { status: 503 }); }
}
