'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Card, Pill } from '@/components/admin/ui';
import { METHOD_SV } from '@/lib/admin/labels';
import { todayDonorLabel } from '@/lib/admin/today-summary';
import type { TodayPayments as Data } from '@/lib/admin/today';
import { fmtSEK } from '@/lib/format';

const POLL_MS = 30_000;
const time = (iso: string) => new Date(iso).toLocaleTimeString('sv-SE', { timeZone: 'Europe/Stockholm', hour: '2-digit', minute: '2-digit' });

export default function TodayPayments({ initial }: { initial: Data | null }) {
  const [data, setData] = useState<Data | null>(initial);
  const [stale, setStale] = useState(initial === null);

  useEffect(() => {
    let live = true;
    const refresh = async () => {
      if (document.hidden) return;
      try {
        const res = await fetch('/api/admin/today', { cache: 'no-store' });
        if (!res.ok) throw new Error(String(res.status));
        const next = (await res.json()) as Data;
        if (live) { setData(next); setStale(false); }
      } catch { if (live) setStale(true); }
    };
    const id = setInterval(refresh, POLL_MS);
    document.addEventListener('visibilitychange', refresh);
    if (initial === null) refresh();
    return () => { live = false; clearInterval(id); document.removeEventListener('visibilitychange', refresh); };
  }, [initial]);

  return (
    <Card>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
        <h3 className="text-lg font-extrabold">Dagens betalningar</h3>
        {data && <p className="text-sm text-mosque-ink/70" aria-live="polite"><b className="tabular-nums text-mosque-ink">{data.count}</b> st · <b className="tabular-nums text-mosque-ink">{fmtSEK(data.sum)}</b> idag</p>}
      </div>
      {!data ? (
        <p role="alert" className="text-sm text-red-700">Kunde inte läsa dagens betalningar. Försöker igen automatiskt.</p>
      ) : data.rows.length === 0 ? (
        <p className="text-sm text-mosque-ink/60">Inga betalningar idag ännu.</p>
      ) : (
        <ul className="divide-y divide-mosque-ink/10">
          {data.rows.map(r => (
            <li key={r.id}>
              <Link href={`/admin/transaktioner/${r.id}`} className="grid grid-cols-[3rem_5.5rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-3 text-sm hover:text-mosque-emerald max-sm:grid-cols-[3rem_minmax(0,1fr)_auto]">
                <time className="tabular-nums text-mosque-ink/60" dateTime={r.at}>{time(r.at)}</time>
                <strong className={`tabular-nums ${r.status === 'refunded' ? 'text-mosque-ink/50 line-through' : ''}`}>{fmtSEK(r.amount_sek)}</strong>
                <span className="min-w-0 truncate max-sm:col-span-3 max-sm:col-start-1 max-sm:row-start-2 max-sm:text-xs">{METHOD_SV[r.method] ?? r.method} · {r.campaign_title ?? '–'} · {todayDonorLabel(r.display_name)}</span>
                <span className="flex gap-1">{r.discrepancy && <Pill tone="red">Avvikelse</Pill>}{r.status === 'refunded' && <Pill tone="grey">Återbetald</Pill>}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {stale && data && <p className="mt-2 text-xs text-amber-800">Kunde inte uppdatera just nu. Visar senaste kända läge.</p>}
    </Card>
  );
}
