'use client';

import { useState } from 'react';
import { Lang } from '@/lib/types';
import { useT } from '@/components/TranslationProvider';
import SwishLogo from './SwishLogo';

// Normalise 07xxxxxxxx / +467xxxxxxxx / 467xxxxxxxx to 467xxxxxxxx; null if not a Swedish mobile.
export function normalizeSwishPhone(raw: string): string | null {
  const d = raw.replace(/[\s-]/g, '').replace(/^\+/, '');
  const m = /^(?:0|46)(7\d{8})$/.exec(d);
  return m ? `46${m[1]}` : null;
}

const PRESETS = [100, 250, 500, 1000];

// Swish Handel: amount + mobile number instead of the static Swish QR/number.
// Payment creation (POST /api/swish/donate) is not wired yet.
export default function SwishPayForm({ lang }: { lang: Lang }) {
  const t = useT();
  const [amount, setAmount] = useState('');
  const [phone, setPhone] = useState('');
  const [errors, setErrors] = useState<{ amount?: string; phone?: string; form?: string }>({});

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const n = Number(amount);
    const next: typeof errors = {};
    if (!/^\d+$/.test(amount.trim()) || n < 10 || n > 100000) next.amount = t(lang, 'swishAmountErr');
    if (!normalizeSwishPhone(phone)) next.phone = t(lang, 'swishPhoneErr');
    if (!next.amount && !next.phone) next.form = t(lang, 'swishNotReady');
    setErrors(next);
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

      <button type="submit" className="mt-6 inline-flex min-h-[56px] w-full items-center justify-center gap-3 rounded-2xl bg-white px-5 text-lg font-extrabold text-[#1a1a1a] shadow-lg shadow-black/30 transition hover:brightness-95 active:scale-[0.99]">
        <SwishLogo className="h-9 w-auto" />
        {t(lang, 'swishPay')}
      </button>
      {errors.form && <p role="status" className="mt-3 text-center text-sm text-mosque-goldLight">{errors.form}</p>}
    </form>
  );
}
