import { supabaseAdmin } from '@/lib/supabase/server';
import { stockholmToday } from './dates';
import { summarizeToday, type TodayRow, type TodaySummary } from './today-summary';

export type TodayPayments = TodaySummary & { today: string; asOf: string };

export async function loadTodayPayments(): Promise<TodayPayments | null> {
  const today = stockholmToday();
  const { data, error } = await supabaseAdmin()
    .from('transactions')
    .select('id, amount_sek, method, status, discrepancy, display_name, received_on, approved_at, created_at, campaign:campaigns(title)')
    .eq('received_on', today)
    .in('status', ['confirmed', 'refunded'])
    .order('created_at', { ascending: false })
    .limit(500);
  if (error) return null;
  const rows: TodayRow[] = ((data ?? []) as unknown as (Omit<TodayRow, 'at' | 'campaign_title'> & { approved_at: string | null; created_at: string; campaign: { title: string } | null })[])
    .map(r => ({ id: r.id, amount_sek: r.amount_sek, method: r.method, status: r.status, discrepancy: r.discrepancy, display_name: r.display_name, received_on: r.received_on, at: r.approved_at ?? r.created_at, campaign_title: r.campaign?.title ?? null }));
  return { ...summarizeToday(rows, today), today, asOf: new Date().toISOString() };
}
