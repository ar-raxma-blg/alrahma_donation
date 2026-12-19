'use client';

import { useEffect, useRef, useState } from 'react';
import { amountError, normalizeSwedishMobile, PHONE_ERROR } from '@/lib/swish/phone';

// "Swish Handel": amount + mobile number + "Betala med Swish". The payment request is created by
// POST /api/swish/donate and confirmed by Swish's callback; this form only starts it and polls the status.
type Phase = 'idle' | 'starting' | 'waiting' | 'paid' | 'cancelled' | 'failed';
const POLL_MS = 2000;
const GIVE_UP_MS = 190_000; // Swish requests expire after about 3 minutes

declare global { interface Window { turnstile?: { render(el: HTMLElement, o: Record<string, unknown>): string; reset(id?: string): void; remove(id?: string): void } } }

export interface CommerceConfig { campaignId: string | null; turnstileSiteKey?: string; testMode: boolean; /** Layout preview: shown, but cannot pay. */ preview?: boolean }

const inputCls = 'mt-1 block w-full rounded-xl border border-white/15 bg-black/30 px-3 py-3 text-base text-white placeholder:text-white/40 focus:border-mosque-goldLight focus:outline-none';

export default function SwishCommerceForm({ config }: { config: CommerceConfig }) {
  const [amount, setAmount] = useState('');
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [showName, setShowName] = useState(false);
  const [errors, setErrors] = useState<{ amount?: string; phone?: string; form?: string }>({});
  const [phase, setPhase] = useState<Phase>('idle');
  const [paidKr, setPaidKr] = useState('');
  const [isPhone, setIsPhone] = useState(false);
  const [token, setToken] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const widget = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | undefined>(undefined);

  useEffect(() => { alive.current = true; setIsPhone(/Android|iPhone|iPad/i.test(navigator.userAgent)); return () => { alive.current = false; if (timer.current) clearTimeout(timer.current); }; }, []);

  useEffect(() => {
    const key = config.turnstileSiteKey;
    if (!key || config.preview) return;
    const render = () => { if (widget.current && window.turnstile && !widgetId.current) widgetId.current = window.turnstile.render(widget.current, { sitekey: key, callback: (t: string) => setToken(t), 'expired-callback': () => setToken('') }); };
    if (window.turnstile) render();
    else {
      const s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'; s.async = true; s.onload = render;
      document.head.appendChild(s);
    }
    return () => { if (widgetId.current) window.turnstile?.remove(widgetId.current); widgetId.current = undefined; };
  }, [config.turnstileSiteKey]);

  function poll(id: string, startedAt: number) {
    timer.current = setTimeout(async () => {
      if (!alive.current) return;
      try {
        const res = await fetch(`/api/swish/status/${id}`, { cache: 'no-store' });
        const data = res.ok ? await res.json() : null;
        if (data?.status === 'paid') return setPhase('paid');
        if (data?.status === 'failed') return setPhase('failed');
        if (data?.status === 'cancelled') return setPhase('cancelled');
      } catch { /* keep waiting */ }
      if (Date.now() - startedAt > GIVE_UP_MS) return setPhase('cancelled');
      poll(id, startedAt);
    }, POLL_MS);
  }

  async function start(mode: 'phone' | 'app') {
    if (config.preview) return;
    const next: typeof errors = {};
    const amountMsg = amountError(amount);
    if (amountMsg) next.amount = amountMsg;
    const payer = mode === 'phone' ? normalizeSwedishMobile(phone, { allowTestAlias: config.testMode }) : null;
    if (mode === 'phone' && !payer) next.phone = PHONE_ERROR;
    if (mode === 'app' && !config.campaignId) next.form = 'Betalningen kunde inte startas. Försök igen.';
    if (config.turnstileSiteKey && !token) next.form = 'Bekräfta att du inte är en robot och försök igen.';
    setErrors(next);
    if (Object.keys(next).length) return;

    setPhase('starting'); setPaidKr(amount.trim());
    try {
      const res = await fetch('/api/swish/donate', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          amountKr: Number(amount), ...(payer ? { payerPhone: payer } : { campaignId: config.campaignId, device: 'mobile' }),
          donorName: showName && name.trim() ? name.trim() : undefined, consentShowName: showName && !!name.trim(),
          turnstileToken: token || undefined
        })
      });
      const data = await res.json().catch(() => ({}));
      if (config.turnstileSiteKey) { window.turnstile?.reset(widgetId.current); setToken(''); }
      if (!res.ok) {
        setPhase('idle');
        setErrors(res.status === 429 && data.message ? { phone: data.message } : { form: data.message || 'Betalningen kunde inte startas. Försök igen.' });
        return;
      }
      setPhase('waiting');
      poll(data.transactionId, Date.now());
      if (data.next?.type === 'app') window.location.href = data.next.url;
    } catch {
      setPhase('idle'); setErrors({ form: 'Betalningen kunde inte startas. Försök igen.' });
    }
  }

  const reset = () => { setPhase('idle'); setErrors({}); };
  const busy = phase === 'starting';

  if (phase === 'paid') return <div role="status" className="py-6 text-center"><p className="text-xl font-extrabold text-mosque-goldLight">Tack! Jazāk Allāhu khayran</p></div>;
  if (phase === 'cancelled' || phase === 'failed') return (
    <div role="status" className="py-4 text-center">
      <p className="text-lg font-bold">{phase === 'cancelled' ? 'Betalningen avbröts' : 'Betalningen gick inte igenom'}</p>
      <button type="button" onClick={reset} className="mt-4 inline-flex min-h-[48px] items-center justify-center rounded-xl bg-mosque-goldLight px-5 py-3 text-base font-extrabold text-mosque-deep hover:brightness-110">Försök igen</button>
    </div>
  );
  if (phase === 'waiting') return (
    <div role="status" className="py-4 text-center">
      <Spinner />
      <p className="mt-3 text-base">Öppna Swish-appen på din telefon och godkänn betalningen på {paidKr} kr.</p>
    </div>
  );

  return (
    <form noValidate onSubmit={e => { e.preventDefault(); void start('phone'); }} className="w-full text-left">
      <p className="text-center text-base text-mosque-muted">Betala direkt med Swish</p>
      <label className="mt-3 block text-sm font-semibold">Belopp (kr)
        <input inputMode="numeric" pattern="[0-9]*" autoComplete="off" value={amount} onChange={e => setAmount(e.target.value.replace(/\D/g, '').slice(0, 6))} aria-invalid={!!errors.amount} aria-describedby={errors.amount ? 'swish-amount-err' : undefined} className={inputCls} placeholder="100" />
      </label>
      {errors.amount && <p id="swish-amount-err" role="alert" className="mt-1 text-sm text-red-300">{errors.amount}</p>}
      <label className="mt-3 block text-sm font-semibold">Ditt mobilnummer
        <input type="tel" inputMode="tel" autoComplete="tel" value={phone} onChange={e => setPhone(e.target.value)} aria-invalid={!!errors.phone} aria-describedby="swish-phone-hint" className={inputCls} placeholder="07X XXX XX XX" />
      </label>
      <p id="swish-phone-hint" className="mt-1 text-xs text-mosque-muted">Används bara för den här betalningen</p>
      {errors.phone && <p role="alert" className="mt-1 text-sm text-red-300">{errors.phone}</p>}
      <label className="mt-3 block text-sm font-semibold">Förnamn (valfritt)
        <input value={name} maxLength={40} autoComplete="given-name" onChange={e => setName(e.target.value)} className={inputCls} />
      </label>
      <label className="mt-2 flex items-center gap-2 text-sm"><input type="checkbox" checked={showName} onChange={e => setShowName(e.target.checked)} className="h-4 w-4" /> Visa mitt förnamn på sidan</label>
      {config.preview && <p role="status" className="mt-3 rounded-xl bg-white/10 p-3 text-center text-sm">Förhandsvisning: betalning med Swish är inte aktiverad ännu.</p>}
      {config.turnstileSiteKey && !config.preview && <div ref={widget} className="mt-3 flex justify-center" />}
      {errors.form && <p role="alert" className="mt-3 text-sm text-red-300">{errors.form}</p>}
      <button type="submit" disabled={busy || config.preview} className="mt-4 inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-full bg-white px-5 py-3 text-base font-extrabold text-[#1a1a1a] shadow hover:brightness-95 disabled:opacity-70">
        {busy && <Spinner small />}Betala med Swish
      </button>
      {isPhone && !config.preview && <button type="button" disabled={busy} onClick={() => void start('app')} className="mt-3 block w-full text-center text-sm font-bold text-mosque-goldLight underline">Swisha från den här telefonen</button>}
    </form>
  );
}

function Spinner({ small }: { small?: boolean }) {
  return <span aria-hidden="true" className={`inline-block animate-spin rounded-full border-2 border-current border-t-transparent ${small ? 'h-4 w-4' : 'h-8 w-8'}`} />;
}
