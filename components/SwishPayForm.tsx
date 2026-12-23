'use client';

import { useEffect, useRef, useState } from 'react';

import { Lang } from '@/lib/types';
import SwishLogo from './SwishLogo';
import { useT } from '@/components/TranslationProvider';

// Normalise 07xxxxxxxx / +467xxxxxxxx / 467xxxxxxxx to 467xxxxxxxx; null if not a Swedish mobile.
export function normalizeSwishPhone(raw: string): string | null {
  const d = raw.replace(/[\s-]/g, '').replace(/^\+/, '');
  if (d === '4671234768') return d; // Swish MSS test payer; server rejects it in production
  const m = /^(?:0|46)(7[02369]\d{7})$/.exec(d);
  return m ? `46${m[1]}` : null;
}

const PRESETS = [500, 1000, 1500, 2000];

type Phase = 'idle' | 'starting' | 'waiting' | 'paid' | 'failed' | 'cancelled' | 'timeout';
const POLL_MS = 3000;
const GIVE_UP_MS = 4 * 60 * 1000; // Swish requests expire after about 3 minutes

// Swish Handel: amount + mobile number instead of the static Swish QR/number.
// POST /api/swish/donate starts the request; the callback confirms it; we poll /api/swish/status.
export default function SwishPayForm({ lang }: { lang: Lang }) {
  const t = useT();
  const [amount, setAmount] = useState('');
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [errors, setErrors] = useState<{ amount?: string; phone?: string; form?: string }>({});
  const [phase, setPhase] = useState<Phase>('idle');
  const [donationId, setDonationId] = useState<string | null>(null);
  const [paidAmount, setPaidAmount] = useState(0);
  const started = useRef(0);

  useEffect(() => {
    if (phase !== 'waiting' || !donationId) return;
    let stop = false;
    const tick = async () => {
      if (stop) return;
      if (Date.now() - started.current > GIVE_UP_MS) { setPhase('timeout'); return; }
      try {
        const res = await fetch(`/api/swish/status/${donationId}`, { cache: 'no-store' });
        const { status } = await res.json();
        if (stop) return;
        if (status === 'confirmed') { setPhase('paid'); return; }
        if (status === 'failed' || status === 'cancelled') { setPhase(status); return; }
      } catch { /* network blip: keep polling */ }
      if (!stop) timer = setTimeout(tick, POLL_MS);
    };
    let timer = setTimeout(tick, POLL_MS);
    return () => { stop = true; clearTimeout(timer); };
  }, [phase, donationId]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const n = Number(amount);
    const next: typeof errors = {};
    if (!/^\d+$/.test(amount.trim()) || n < 10 || n > 100000) next.amount = t(lang, 'swishAmountErr');
    const normalized = normalizeSwishPhone(phone);
    if (!normalized) next.phone = t(lang, 'swishPhoneErr');
    setErrors(next);
    if (next.amount || next.phone || phase === 'starting') return;

    setPhase('starting');
    try {
      const res = await fetch('/api/swish/donate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ amountKr: n, payerPhone: normalized, ...(name.trim() ? { donorName: name.trim(), showName: true } : {}) }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.donationId) { setErrors({ form: body.error || t(lang, 'swishStartErr') }); setPhase('idle'); return; }
      setPaidAmount(n); setDonationId(body.donationId); started.current = Date.now(); setPhase('waiting');
    } catch {
      setErrors({ form: t(lang, 'swishStartErr') }); setPhase('idle');
    }
  }

  function reset() { setPhase('idle'); setDonationId(null); setErrors({}); }

  if (phase !== 'idle' && phase !== 'starting') {
    const done = phase === 'paid';
    const msg = phase === 'waiting' ? t(lang, 'swishWaiting').replace('{amount}', paidAmount.toLocaleString('sv-SE'))
      : phase === 'paid' ? t(lang, 'swishPaid') : phase === 'cancelled' ? t(lang, 'swishCancelled') : phase === 'timeout' ? t(lang, 'swishTimeout') : t(lang, 'swishFailed');
    return (
      <div className="w-full text-center" role="status" aria-live="polite">
        <SwishLogo className="mx-auto h-9 w-auto" />
        {phase === 'waiting' && <div aria-hidden className="mx-auto mt-5 h-8 w-8 animate-spin rounded-full border-4 border-white/20 border-t-mosque-goldLight" />}
        <p className={`mt-4 text-lg font-bold ${done ? 'text-mosque-goldLight' : 'text-white'}`}>{msg}</p>
        {phase !== 'waiting' && !done && (
          <button type="button" onClick={reset} className="mt-5 inline-flex min-h-[48px] w-full items-center justify-center rounded-xl bg-mosque-goldLight px-5 text-base font-extrabold text-mosque-deep hover:brightness-110">{t(lang, 'swishRetry')}</button>
        )}
        <button type="button" onClick={reset} className="mt-3 inline-flex min-h-[48px] w-full items-center justify-center rounded-xl border border-white/20 px-5 text-base font-bold text-white hover:border-white/40">← {t(lang, 'swishBack')}</button>
      </div>
    );
  }

  const label = 'block text-sm font-bold text-white';
  const box = (bad?: string) => `mt-2 flex min-h-[56px] items-center rounded-2xl border bg-black/40 px-4 transition focus-within:border-mosque-goldLight focus-within:ring-2 focus-within:ring-mosque-goldLight/40 ${bad ? 'border-red-300' : 'border-white/20'}`;
  const input = 'min-w-0 flex-1 bg-transparent text-xl font-semibold text-white outline-none placeholder:font-normal placeholder:text-white/35 focus-visible:outline-none';

  return (
    <form onSubmit={submit} noValidate className="w-full text-start">
      <div className="flex items-center justify-center gap-2 text-base font-semibold text-mosque-muted">
        <SwishLogo className="h-9 w-auto" />
        <span>{t(lang, 'swishPayTitle')}</span>
      </div>

      <div className="mt-5">
        <label htmlFor="swish-amount" className={label}>{t(lang, 'swishAmount')}</label>
        <div className={box(errors.amount)}>
          <input id="swish-amount" inputMode="numeric" autoComplete="off" placeholder="0" value={amount} onChange={e => setAmount(e.target.value.replace(/[^\d]/g, ''))} aria-invalid={!!errors.amount} aria-describedby={errors.amount ? 'swish-amount-err' : undefined} className={input} dir="ltr" />
          <span className="ms-2 text-base font-bold text-mosque-muted">kr</span>
        </div>
        <div className="mt-3 grid grid-cols-4 gap-2">
          {PRESETS.map(p => (
            <button key={p} type="button" onClick={() => setAmount(String(p))} aria-pressed={amount === String(p)} className={`min-h-[44px] rounded-xl border text-sm font-bold transition ${amount === String(p) ? 'border-mosque-goldLight bg-mosque-goldLight/15 text-mosque-goldLight' : 'border-white/20 text-white hover:border-white/40'}`}>
              {p.toLocaleString('sv-SE')}
            </button>
          ))}
        </div>
        {errors.amount && <p id="swish-amount-err" role="alert" className="mt-2 text-sm text-red-300">{errors.amount}</p>}
      </div>

      <div className="mt-5">
        <label htmlFor="swish-phone" className={label}>{t(lang, 'swishPhone')}</label>
        <div className={box(errors.phone)}>
          <span aria-hidden className="me-2 text-lg">📱</span>
          <input id="swish-phone" type="tel" inputMode="tel" autoComplete="tel" placeholder="070 123 45 67" value={phone} onChange={e => setPhone(e.target.value)} aria-invalid={!!errors.phone} aria-describedby="swish-phone-msg" className={input} dir="ltr" />
        </div>
        <p id="swish-phone-msg" role={errors.phone ? 'alert' : undefined} className={`mt-2 text-sm ${errors.phone ? 'text-red-300' : 'text-mosque-muted'}`}>{errors.phone || t(lang, 'swishPhoneHint')}</p>
      </div>

      <div className="mt-5">
        <label htmlFor="swish-name" className={label}>{t(lang, 'swishName')}</label>
        <div className={box()}>
          <input id="swish-name" type="text" autoComplete="given-name" maxLength={30} value={name} onChange={e => setName(e.target.value)} aria-describedby="swish-name-msg" className={input} />
        </div>
        <p id="swish-name-msg" className="mt-2 text-sm text-mosque-muted">{t(lang, 'swishNameHint')}</p>
      </div>

      <button type="submit" disabled={phase === 'starting'} className="mt-6 inline-flex min-h-[56px] w-full items-center justify-center gap-3 rounded-2xl bg-white px-5 text-lg font-extrabold text-[#1a1a1a] shadow-lg shadow-black/30 transition hover:brightness-95 active:scale-[0.99] disabled:opacity-60">
        <SwishLogo className="h-9 w-auto" />
        {t(lang, 'swishPay')}
      </button>
      {errors.form && <p role="alert" className="mt-3 text-center text-sm text-mosque-goldLight">{errors.form}</p>}
    </form>
  );
}
