import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/server';
import { swishEnabled, SwishConfigError } from '@/lib/swish/config';
import { getSwishClient } from '@/lib/swish/client';
import { donateSchema, fetchSwishQr, startDonation } from '@/lib/swish/donate';
import { createRateLimiter, isSameOrigin, isSessionId, newSessionId, SESSION_COOKIE, SESSION_COOKIE_OPTIONS, verifyTurnstile } from '@/lib/swish/guards';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const tooMany = createRateLimiter(10, 60_000);

export async function POST(req: NextRequest) {
  if (!swishEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL;
  if (!isSameOrigin(req.headers.get('origin'), req.headers.get('host'), siteUrl)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  if (tooMany(ip)) return NextResponse.json({ error: 'rate_limited' }, { status: 429 });

  let json: unknown;
  try { json = await req.json(); } catch { return NextResponse.json({ error: 'invalid' }, { status: 400 }); }
  const parsed = donateSchema.safeParse(json);
  if (!parsed.success) return NextResponse.json({ error: 'invalid' }, { status: 400 });
  const input = parsed.data;

  let client;
  try { client = getSwishClient(); }
  catch (e) {
    console.error(e instanceof SwishConfigError ? e.message : 'Swish client unavailable');
    return NextResponse.json({ error: 'unavailable' }, { status: 503 });
  }
  const human = await verifyTurnstile(input.turnstileToken, ip, { secret: process.env.TURNSTILE_SECRET_KEY, swishEnv: client.config.env });
  if (!human) return NextResponse.json({ error: 'bot_check_failed' }, { status: 403 });
  if (!process.env.SUPABASE_SECRET_KEY) return NextResponse.json({ error: 'unavailable' }, { status: 503 });

  const existing = req.cookies.get(SESSION_COOKIE)?.value;
  const session = isSessionId(existing) ? existing : newSessionId();
  const db = supabaseAdmin();
  const result = await startDonation({
    startRecord: async args => {
      const { data, error } = await db.rpc('start_swish_donation', args);
      return { data: data as { id: string; slug: string } | null, error };
    },
    markFailed: async (id, reason) => {
      await db.from('transactions').update({ status: 'failed', failure_reason: reason }).eq('id', id).eq('status', 'pending_provider');
    },
    swish: client,
    fetchQr: token => fetchSwishQr(token, client.config.env),
    config: client.config,
    siteUrl: siteUrl ?? client.config.callbackBaseUrl
  }, input, session);

  const res = NextResponse.json(result.body, { status: result.status });
  res.cookies.set(SESSION_COOKIE, session, SESSION_COOKIE_OPTIONS);
  return res;
}
