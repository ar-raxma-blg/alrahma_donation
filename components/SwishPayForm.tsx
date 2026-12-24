'use client';

import { useEffect, useRef, useState } from 'react';

import { Lang } from '@/lib/types';
import SwishLogo from './SwishLogo';
import { useT } from '@/components/TranslationProvider';
import { armOpenFallback, browserFallbackEnv, browserPollEnv, buildSwishAppUrl, canReuseToken, detectDevice, fetchServerStatus, isFinal, startPolling, statusView, type Device } from '@/lib/swish/mcommerce';

// Normalise 07xxxxxxxx / +467xxxxxxxx / 467xxxxxxxx to 467xxxxxxxx; null if not a Swedish mobile.
export function normalizeSwishPhone(raw: string): string | null {
  const d = raw.replace(/[\s-]/g, '').replace(/^\+/, '');
  if (d === '4671234768') return d; // Swish MSS test payer; server rejects it in production
  const m = /^(?:0|46)(7[02369]\d{7})$/.exec(d);
  return m ? `46${m[1]}` : null;
}

const PRESETS = [500, 1000, 1500, 2000];

type Phase = 'idle' | 'starting' | 'waiting' | 'paid' | 'failed' | 'cancelled' | 'timeout';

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
  // Mobile: "Öppna Swish" (app switch, no number). Desktop and in-app browsers: the phone-number flow.
  const [device, setDevice] = useState<Device>('desktop');
  const [usePhone, setUsePhone] = useState(true);
  const [notOpened, setNotOpened] = useState(false);
  const cancelFallback = useRef<() => void>(() => {});
  // The token lives only in memory: never stored, never logged.
  const issuedRef = useRef<{ id: string; token: string; at: number } | null>(null);
  useEffect(() => {
    const d = detectDevice(navigator.userAgent);
    setDevice(d); setUsePhone(d !== 'mobile');
    return () => cancelFallback.current();
  }, []);

  // Backoff polling of OUR status route (2 s, 3 s, 5 s, then 10 s; paused while the tab is hidden; 3 minutes).
  useEffect(() => {
    if (phase !== 'waiting' || !donationId) return;
    return startPolling(browserPollEnv(), async () => {
      const v = statusView(await fetchServerStatus(donationId), Date.now() - started.current);
      if (v === 'paid') setPhase('paid');
      else if (v === 'declined') setPhase('failed');
      else if (v === 'cancelled') setPhase('cancelled');
      else if (v === 'unconfirmed') setPhase('timeout');
      return isFinal(v) || v === 'unconfirmed';
    });
  }, [phase, donationId]);

  // Switch to the Swish app (only ever from a tap). If the page is still visible after 4 s the app did not open.
  function openApp(id: string, token: string) {
    cancelFallback.current();
    cancelFallback.current = armOpenFallback(browserFallbackEnv(), () => { setNotOpened(true); setPhase('idle'); });
    window.location.href = buildSwishAppUrl(token, id, window.location.origin);
  }

  // "Öppnades inte Swish? Tryck här": same token while it is under 2.5 minutes old, a new request only after that.
  function retryOpen() {
    const issued = issuedRef.current;
    if (issued && canReuseToken(issued.at, Date.now())) {
      setNotOpened(false); setDonationId(issued.id); setPhase('waiting');
      openApp(issued.id, issued.token);
    } else {
      issuedRef.current = null;
      void submit();
    }
  }

  // Runs only from the donor's tap on the button. M-commerce: no number, the server returns { id, token } and we
  // switch to the Swish app in this same click flow.
  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
    const appFlow = !usePhone;
    const n = Number(amount);
    const next: typeof errors = {};
    if (!/^\d+$/.test(amount.trim()) || n < 10 || n > 100000) next.amount = t(lang, 'swishAmountErr');
    const normalized = appFlow ? null : normalizeSwishPhone(phone);
    if (!appFlow && !normalized) next.phone = t(lang, 'swishPhoneErr');
    setErrors(next);
    if (next.amount || next.phone || phase === 'starting') return;

    cancelFallback.current(); setNotOpened(false);
    setPhase('starting');
    try {
      const who = name.trim() ? { donorName: name.trim(), showName: true } : {};
      const payload = appFlow ? { amountKr: n, flow: 'mcommerce', ...who } : { amountKr: n, flow: 'ecommerce', payerPhone: normalized, ...who };
      const res = await fetch('/api/swish/donate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const body = await res.json().catch(() => ({}));
      const id: string | undefined = body.id ?? body.donationId;
      if (!res.ok || !id || (appFlow && typeof body.token !== 'string')) { setErrors({ form: body.error || t(lang, 'swishStartErr') }); setPhase('idle'); return; }
      setPaidAmount(n); setDonationId(id); started.current = Date.now(); setPhase('waiting');
      if (appFlow) {
        issuedRef.current = { id, token: body.token, at: Date.now() };
        openApp(id, body.token);
      }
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
        {phase !== 'waiting' && phase !== 'timeout' && !done && (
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

      {device === 'inapp' && <p role="note" className="mt-5 rounded-xl border border-mosque-goldLight/40 bg-mosque-goldLight/10 p-3 text-sm font-semibold text-white">{t(lang, 'swishInAppHint')}</p>}
      {notOpened && (
        <div role="alert" className="mt-5 rounded-xl border border-mosque-goldLight/40 bg-mosque-goldLight/10 p-3 text-sm text-white">
          <button type="button" onClick={retryOpen} disabled={phase === 'starting'} className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-mosque-goldLight px-4 text-sm font-extrabold text-mosque-deep hover:brightness-110 disabled:opacity-60">{t(lang, 'swishNotOpened')}</button>
          <button type="button" onClick={() => { setUsePhone(true); setNotOpened(false); }} className="mt-2 inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-white/20 px-4 text-sm font-bold text-white hover:border-white/40">{t(lang, 'swishUsePhone')}</button>
        </div>
      )}

      {usePhone && <div className="mt-5">
        <label htmlFor="swish-phone" className={label}>{t(lang, 'swishPhone')}</label>
        <div className={box(errors.phone)}>
          <span aria-hidden className="me-2 text-lg">📱</span>
          <input id="swish-phone" type="tel" inputMode="tel" autoComplete="tel" placeholder="070 123 45 67" value={phone} onChange={e => setPhone(e.target.value)} aria-invalid={!!errors.phone} aria-describedby="swish-phone-msg" className={input} dir="ltr" />
        </div>
        <p id="swish-phone-msg" role={errors.phone ? 'alert' : undefined} className={`mt-2 text-sm ${errors.phone ? 'text-red-300' : 'text-mosque-muted'}`}>{errors.phone || t(lang, 'swishPhoneHint')}</p>
      </div>}

      <div className="mt-5">
        <label htmlFor="swish-name" className={label}>{t(lang, 'swishName')}</label>
        <div className={box()}>
          <input id="swish-name" type="text" autoComplete="given-name" maxLength={30} value={name} onChange={e => setName(e.target.value)} aria-describedby="swish-name-msg" className={input} />
        </div>
        <p id="swish-name-msg" className="mt-2 text-sm text-mosque-muted">{t(lang, 'swishNameHint')}</p>
      </div>

      <button type="submit" disabled={phase === 'starting'} className="mt-6 inline-flex min-h-[56px] w-full items-center justify-center gap-3 rounded-2xl bg-white px-5 text-lg font-extrabold text-[#1a1a1a] shadow-lg shadow-black/30 transition hover:brightness-95 active:scale-[0.99] disabled:opacity-60">
        <SwishLogo className="h-9 w-auto" />
        {usePhone ? t(lang, 'swishPay') : t(lang, 'swishOpenApp')}
      </button>
      {device === 'mobile' && (
        <button type="button" onClick={() => { setUsePhone(u => !u); setNotOpened(false); setErrors({}); }} className="mt-3 w-full text-center text-sm font-semibold text-mosque-muted underline underline-offset-4 hover:text-white">
          {usePhone ? t(lang, 'swishUseApp') : t(lang, 'swishUsePhone')}
        </button>
      )}
      {errors.form && <p role="alert" className="mt-3 text-center text-sm text-mosque-goldLight">{errors.form}</p>}
    </form>
  );
}
