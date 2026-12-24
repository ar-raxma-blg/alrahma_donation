import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { probePaymentRequest } from '@/lib/swish/client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Owner only. GETs a random, non-existent payment request through the same mTLS agent as real payments.
// httpStatus 404 = certificate and TLS work. A tlsError = certificate, passphrase or CA is wrong. No secrets are returned.
export async function GET(req: NextRequest) {
  const guard = await requireAdmin(req, 'owner');
  if (guard) return guard;
  const r = await probePaymentRequest();
  return NextResponse.json({
    swishEnv: process.env.SWISH_ENV ?? null,
    vercelEnv: process.env.VERCEL_ENV ?? null,
    ok: r.httpStatus === 404,
    httpStatus: r.httpStatus ?? null,
    tlsError: r.tlsError ?? null,
    durationMs: r.durationMs
  }, { headers: { 'Cache-Control': 'no-store' } });
}
