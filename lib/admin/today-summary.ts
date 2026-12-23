// "Dagens betalningar": today's payments in Swedish time. Pure, so it can be tested without a database.
export type TodayRow = {
  id: string; amount_sek: number; method: string; status: string; discrepancy: boolean; display_name: string | null;
  received_on: string; at: string; campaign_title: string | null;
};

export type TodaySummary = { rows: TodayRow[]; count: number; sum: number };

const firstName = (name: string | null) => (name ?? '').trim().split(/\s+/)[0] ?? '';
export const todayDonorLabel = (name: string | null) => firstName(name) || 'Anonym';

/** Rows received on `today` (Stockholm date, from 00:00) that were confirmed, newest first. A refunded one stays visible
 *  with its badge but, like a payment with an open discrepancy, is not part of the day's count and sum (it is not in the total). */
export function summarizeToday(all: TodayRow[], today: string): TodaySummary {
  const rows = all
    .filter(r => r.received_on === today && (r.status === 'confirmed' || r.status === 'refunded'))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const counted = rows.filter(r => r.status === 'confirmed' && !r.discrepancy);
  return { rows, count: counted.length, sum: counted.reduce((s, r) => s + r.amount_sek, 0) };
}
