import { createClient } from '@supabase/supabase-js';
import { swishCommerceReady } from '@/lib/swish-commerce';
import { paypalUrl, qrSvg, swishUrl } from '@/lib/qr';

import TrackerClient from './TrackerClient';
import { supabaseAdmin } from '@/lib/supabase/server';
import { resolveController } from '@/lib/privacy-policy';
import TranslationProvider from '@/components/TranslationProvider';
import { getTranslationOverrides } from '@/lib/translations-server';

// ISR: rendered at most once per 30 s instead of on every request. Nothing here may read cookies, headers or
// searchParams (that would make it dynamic again); ?ref= is read in the browser (TrackerClient).
export const revalidate = 30;

export default async function TrackerPage() {
  // Public reads use the publishable key and the public_donations view; only
  // payment settings need the server key.
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    { auth: { persistSession: false } }
  );

  const [{ data: totals }, { data: donations }, { data: settings }, overrides] = await Promise.all([
    supabase.from('homepage_totals').select('*').single(),
    supabase
      .from('public_donations')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(20),
    supabaseAdmin().from('campaign_settings').select('*').eq('id', 'main').single(),
    getTranslationOverrides()
  ]);

  const swish = settings?.swish_number ? swishUrl(settings.swish_number) : null;
  const paypal = settings?.paypal_link ? paypalUrl(settings.paypal_link) : null;
  const cardLink = settings?.card_link?.trim();
  const card = cardLink ? (/^https?:\/\//i.test(cardLink) ? cardLink : `https://${cardLink}`) : null;
  const bankRows = (
    [
      ['bankgiro', settings?.bankgiro],
      ['plusgiro', settings?.plusgiro],
      ['iban', settings?.iban],
      ['bic', settings?.bic],
      ['accountHolder', settings?.account_holder],
      ['bankName', settings?.bank_name],
      ['accountNumber', settings?.account_number]
    ] as [string, string | undefined][]
  ).filter(([, v]) => v && v.trim()) as [string, string][];
  const showQr = settings?.show_qr_codes !== false;
  // Both the admin toggle and the server config must be on (never trust the DB flag alone).
  const swishCommerce = settings?.swish_commerce_enabled === true && swishCommerceReady();
  const showBank = settings?.show_bank_transfer !== false;
  const qrCodes = {
    swish: swishCommerce ? { kind: 'swish' as const, commerce: true } : !showQr ? undefined : swish || settings?.swish_qr_url ? { kind: 'swish' as const, svg: swish ? await qrSvg(swish) : undefined, imageUrl: settings?.swish_qr_url || undefined, detail: settings?.swish_number || undefined } : undefined,
    // PayPal only uses its own configured link/image; never reuse Swish here.
    paypal: !showQr ? undefined : settings?.paypal_qr_url
      ? { kind: 'paypal' as const, imageUrl: settings.paypal_qr_url, detail: settings.paypal_link?.replace(/^https?:\/\//i, '') || undefined, href: paypal || undefined }
      : paypal
      ? { kind: 'paypal' as const, svg: await qrSvg(paypal), detail: settings!.paypal_link.replace(/^https?:\/\//i, ''), href: paypal! }
      : undefined,
    card: card ? { kind: 'card' as const, svg: await qrSvg(card), detail: settings!.card_link.replace(/^https?:\/\//i, ''), href: card! } : undefined,
    bank: showBank && bankRows.length
      ? { kind: 'bank' as const, rows: bankRows }
      : undefined
  };

  return (
    <TranslationProvider overrides={overrides}>
    <TrackerClient
      qrCodes={qrCodes}
      goal={Number(totals?.goal_sek ?? 0)}
      raised={Number(totals?.raised_sek ?? 0)}
      updatedAt={totals?.updated_at ?? null}
      refreshProgress
      initialDonations={donations ?? []}
      subtitle={null}
      isLive={settings?.is_live ?? true}
      pausedMessage={settings?.paused_message ?? null}
      showLiveFeed={settings?.show_live_feed !== false}
      projectImageUrl={settings?.project_image_url || null}
      org={resolveController(settings?.privacy_policy)}
    />
    </TranslationProvider>
  );
}
