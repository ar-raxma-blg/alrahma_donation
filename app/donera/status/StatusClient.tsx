'use client';

import { useEffect, useRef, useState } from 'react';
import SwishLogo from '@/components/SwishLogo';
import { useT } from '@/components/TranslationProvider';
import { useLang } from '@/lib/use-lang';
import { isFinal, POLL_INTERVAL_MS, POLL_MAX_MS, statusView, type StatusView } from '@/lib/swish/mcommerce';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function StatusClient({ id }: { id?: string }) {
  const t = useT();
  const [lang] = useLang('sv');
  const valid = !!id && UUID.test(id);
  const [view, setView] = useState<StatusView>('waiting');
  const started = useRef(Date.now());

  useEffect(() => {
    if (!valid) return;
    let stop = false; let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      const elapsed = Date.now() - started.current;
      let server: string | undefined;
      try {
        const res = await fetch(`/api/swish/status/${id}`, { cache: 'no-store' });
        if (res.ok) server = (await res.json()).status;
      } catch { /* network blip: keep polling */ }
      if (stop) return;
      const v = statusView(server, elapsed);
      setView(v);
      if (!isFinal(v) && v !== 'unconfirmed') timer = setTimeout(tick, POLL_INTERVAL_MS);
    };
    tick();
    const giveUp = setTimeout(() => { if (!stop) setView(v => (isFinal(v) ? v : 'unconfirmed')); stop = true; clearTimeout(timer); }, POLL_MAX_MS);
    return () => { stop = true; clearTimeout(timer); clearTimeout(giveUp); };
  }, [id, valid]);

  const msg = !valid ? t(lang, 'swishStartErr')
    : view === 'paid' ? t(lang, 'swishPaid')
    : view === 'cancelled' ? t(lang, 'swishCancelled')
    : view === 'declined' ? t(lang, 'swishDeclined')
    : t(lang, 'swishStatusPending');
  const waiting = valid && view === 'waiting';

  return (
    <main dir={lang === 'ar' ? 'rtl' : 'ltr'} className="flex min-h-screen items-center justify-center bg-[radial-gradient(circle_at_50%_-10%,#1a3c21_0%,#0e2a14_55%,#081a0c_100%)] px-4 text-mosque-cream">
      <div className="w-full max-w-md rounded-3xl border border-white/10 bg-black/20 p-6 text-center" role="status" aria-live="polite">
        <SwishLogo className="mx-auto h-9 w-auto" />
        <h1 className="mt-3 text-base font-semibold text-mosque-muted">{t(lang, 'swishStatusTitle')}</h1>
        {waiting && <div aria-hidden className="mx-auto mt-5 h-8 w-8 animate-spin rounded-full border-4 border-white/20 border-t-mosque-goldLight" />}
        <p className={`mt-4 text-lg font-bold ${view === 'paid' && valid ? 'text-mosque-goldLight' : 'text-white'}`}>{msg}</p>
        {view === 'unconfirmed' && valid && <p className="mt-2 text-sm text-mosque-muted">{t(lang, 'swishTimeout')}</p>}
        <a href={`/?lang=${lang}`} className="mt-6 inline-flex min-h-[48px] w-full items-center justify-center rounded-xl border border-white/20 px-5 text-base font-bold text-white hover:border-white/40">{t(lang, 'swishStatusHome')}</a>
      </div>
    </main>
  );
}
