'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { Card } from '@/components/admin/ui';
import { markDiscrepancy, registerManualRefund, resolveDiscrepancy } from '../actions';

const field = 'rounded-lg border border-mosque-ink/15 px-3 py-2 text-sm';
const btn = 'rounded-lg px-4 py-2 text-sm font-bold disabled:opacity-60';

function useRun() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const run = (fn: () => Promise<{ ok: boolean; error?: string }>) => start(async () => {
    const res = await fn();
    if (!res.ok) return setError(res.error ?? 'Något gick fel.');
    setError(null);
    router.refresh();
  });
  return { pending, error, setError, run };
}

// Owner only. Records a refund that was ALREADY paid back through the bank; it sends nothing to Swish.
export function ManualRefundForm({ id, amount, today }: { id: string; amount: number; today: string }) {
  const { pending, error, setError, run } = useRun();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [date, setDate] = useState(today);
  const [sum, setSum] = useState(String(amount));
  const [text, setText] = useState('');
  const ready = text.trim().length >= 3 && date !== '' && /^\d+$/.test(sum);

  return (
    <Card>
      <h2 className="mb-2 text-base font-extrabold">Registrera manuell återbetalning</h2>
      {!open ? (
        <button onClick={() => setOpen(true)} className={`${btn} bg-mosque-ink/10`}>Registrera manuell återbetalning…</button>
      ) : (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-mosque-ink/60">Använd bara när pengarna redan har betalats tillbaka via banken. Ingenting skickas till Swish. Hela beloppet ({amount} kr) tas bort ur totalen.</p>
          <label htmlFor="mr-date" className="text-xs font-bold text-mosque-ink/60">Datum för återbetalningen</label>
          <input id="mr-date" type="date" max={today} value={date} onChange={(e) => setDate(e.target.value)} className={field} />
          <label htmlFor="mr-amount" className="text-xs font-bold text-mosque-ink/60">Belopp (hela kronor, hela gåvan)</label>
          <input id="mr-amount" inputMode="numeric" value={sum} onChange={(e) => setSum(e.target.value)} className={field} />
          <label htmlFor="mr-comment" className="text-xs font-bold text-mosque-ink/60">Kommentar (krävs), t.ex. “Återbetalt via Swedbank 2026-12-27, ref …”</label>
          <textarea id="mr-comment" rows={2} value={text} onChange={(e) => setText(e.target.value)} className={field} />
          {error && <div role="alert" className="text-sm font-semibold text-red-700">{error}</div>}
          {!confirming ? (
            <div className="flex gap-2">
              <button disabled={!ready || pending} onClick={() => { setError(null); setConfirming(true); }} className={`${btn} bg-red-600 text-white`}>Registrera…</button>
              <button onClick={() => setOpen(false)} className={`${btn} bg-mosque-ink/10`}>Avbryt</button>
            </div>
          ) : (
            <div role="alertdialog" aria-labelledby="mr-confirm" className="rounded-xl border border-red-200 bg-red-50 p-3">
              <p id="mr-confirm" className="text-sm font-bold text-red-900">Har pengarna redan betalats tillbaka via banken?</p>
              <div className="mt-2 flex gap-2">
                <button disabled={pending} onClick={() => run(() => registerManualRefund(id, { refunded_on: date, amount_sek: sum, comment: text }))} className={`${btn} bg-red-600 text-white`}>Ja, registrera</button>
                <button disabled={pending} onClick={() => setConfirming(false)} className={`${btn} bg-mosque-ink/10`}>Nej, tillbaka</button>
              </div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

// Owner or kassör (any admin). Mark: the provider says PAID but the money is not on the bank statement.
export function DiscrepancyForm({ id, open: isOpen, markedByMe }: { id: string; open: boolean; markedByMe: boolean }) {
  const { pending, error, run } = useRun();
  const [show, setShow] = useState(false);
  const [text, setText] = useState('');
  const ready = text.trim().length >= 3;
  const cta = isOpen ? 'Lös avvikelse' : 'Markera avvikelse';

  return (
    <Card>
      <h2 className="mb-2 text-base font-extrabold">{isOpen ? 'Öppen avvikelse' : 'Avvikelse'}</h2>
      {isOpen && markedByMe ? (
        <p className="text-sm text-mosque-ink/70">Du markerade avvikelsen själv. En annan admin måste lösa den (fyra ögon).</p>
      ) : !show ? (
        <button onClick={() => setShow(true)} className={`${btn} ${isOpen ? 'bg-mosque-emerald text-white' : 'bg-mosque-ink/10'}`}>{cta}…</button>
      ) : (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-mosque-ink/60">{isOpen ? 'Gåvan räknas med i totalen igen när avvikelsen är löst.' : 'Använd när Swish säger betald men pengarna aldrig kom in på kontot. Gåvan räknas inte i totalen så länge avvikelsen är öppen.'}</p>
          <label htmlFor="dc-comment" className="text-xs font-bold text-mosque-ink/60">Kommentar (krävs), t.ex. {isOpen ? '“Hittad på kontot 2026-12-28”' : '“Finns inte på kontoutdraget 2026-12-24”'}</label>
          <textarea id="dc-comment" rows={2} value={text} onChange={(e) => setText(e.target.value)} className={field} />
          {error && <div role="alert" className="text-sm font-semibold text-red-700">{error}</div>}
          <div className="flex gap-2">
            <button disabled={!ready || pending} onClick={() => run(() => (isOpen ? resolveDiscrepancy(id, text) : markDiscrepancy(id, text)))} className={`${btn} ${isOpen ? 'bg-mosque-emerald text-white' : 'bg-red-600 text-white'}`}>{cta}</button>
            <button onClick={() => setShow(false)} className={`${btn} bg-mosque-ink/10`}>Avbryt</button>
          </div>
        </div>
      )}
    </Card>
  );
}
