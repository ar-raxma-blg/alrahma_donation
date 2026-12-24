import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';
// Served from the CDN: the function runs at most about 4 times a minute whatever the number of visitors.
const CACHE = 'public, s-maxage=15, stale-while-revalidate=60';
export async function GET() {
  const { data, error } = await supabaseAdmin().from('homepage_totals').select('goal_sek, raised_sek, updated_at').single();
  if (error || !data) return NextResponse.json({ error: 'Kunde inte läsa insamlingen.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  return NextResponse.json({ raised: Number(data.raised_sek), goal: Number(data.goal_sek), updatedAt: data.updated_at ?? null }, { headers: { 'Cache-Control': CACHE } });
}
