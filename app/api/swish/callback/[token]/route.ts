import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { swishEnabled } from '@/lib/swish/config';
import { handleCallback } from '@/lib/swish/reconcile';
import { createSwishStore } from '@/lib/swish/store';

export const runtime = 'nodejs'; // mTLS needs Node, never Edge
export const dynamic = 'force-dynamic';

// Swish POSTs here (HTTPS, port 443). The path token and the callbackIdentifier are checked, and the
// status is always re-fetched from Swish before anything is confirmed. Bodies are never logged.
export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  if (!swishEnabled()) return new NextResponse(null, { status: 404 });
  const { token } = await params;
  let body: unknown = null;
  try { body = await req.json(); } catch { /* handled as 400 */ }
  let store;
  try { store = createSwishStore(); } catch { return new NextResponse(null, { status: 500 }); }
  try {
    const result = await handleCallback(store, token, Object.fromEntries(req.headers), body);
    return new NextResponse(null, { status: result.status });
  } catch { return new NextResponse(null, { status: 500 }); }
}
