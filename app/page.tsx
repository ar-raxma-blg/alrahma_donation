import { createClient } from '@supabase/supabase-js';
import { paypalUrl, qrSvg, swishUrl } from '@/lib/qr';

import { PublicDonation } from '@/lib/types';
import { cleanInviteCode } from '@/lib/invites';
import TrackerClient from './TrackerClient';
import { supabaseAdmin } from '@/lib/supabase/server';
import { resolveController } from '@/lib/privacy-policy';
import TranslationProvider from '@/components/TranslationProvider';
import { getTranslationOverrides } from '@/lib/translations-server';
import { swishCommerceReadiness, swishHandelPreview } from '@/lib/swish/readiness';

export const revalidate = 0; 

// Dev-only preview data so the layout can be reviewed with realistic content.
// Open /?demo=1 locally; ignored in production builds.
function demoDonations(): PublicDonation[] {
  const rows: [string, number, string | null, boolean, number][] = [
    ['Ahmed Hassan', 5000, 'May Allah accept it from us all', false, 2],
    ['Anonymous', 1000, null, true, 11],
    ['Fatima Ali', 250, 'For my parents', false, 34],
    ['Omar Yusuf', 10000, 'Sadaqah jariyah', false, 95],
    ['Aisha Mohamed', 500, null, false, 180],
    ['Anonymous', 2000, 'Barakallahu feekum', true, 360],
    ['Ibrahim Nur', 100, null, false, 720],
    ['Maryam Abdi', 7500, 'In memory of my grandfather', false, 1440]
  ];
  return rows.map(([display_name, amount_sek, message, is_anonymous, minsAgo], i) => ({
    id: `demo-${i}`,
    display_name,
    amount_sek,
    message,
    is_anonymous,
    created_at: new Date(Date.now() - minsAgo * 60_000).toISOString()
  }));
}

export default async function TrackerPage({ searchParams: searchParamsPromise }: { searchParams: Promise<{ demo?: string; ref?: string }> }) {
  const searchParams = await searchParamsPromise;
  const demo = process.env.NODE_ENV !== 'production' && searchParams.demo === '1';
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
  // Swish Handel needs BOTH the database toggle and the environment flag. When active, the Swish number
  // (a 123- Commerce number) and the static QR are never put into the page.
  // Not ready but SWISH_HANDEL_PREVIEW=true: the form is shown as a layout preview that cannot pay.
  const commerceReady = swishCommerceReadiness().ready;
  const swishCommerce = settings?.swish_commerce_enabled === true && (commerceReady || swishHandelPreview());
  const commerceCampaign = swishCommerce
    ? (await supabaseAdmin().from('campaigns').select('id').eq('slug', 'al-rahma-main').maybeSingle()).data
    : null;
  const showBank = settings?.show_bank_transfer !== false;
  const qrCodes = {
    swish: swishCommerce
      ? { kind: 'swish' as const, commerce: { campaignId: (commerceCampaign?.id as string | undefined) ?? null, turnstileSiteKey: process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || undefined, testMode: process.env.SWISH_ENV === 'test', preview: !commerceReady } }
      : !showQr ? undefined : swish || settings?.swish_qr_url ? { kind: 'swish' as const, svg: swish ? await qrSvg(swish) : undefined, imageUrl: settings?.swish_qr_url || undefined, detail: settings?.swish_number || undefined } : undefined,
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
      raised={demo ? 3250000 : Number(totals?.raised_sek ?? 0)}
      updatedAt={demo ? null : totals?.updated_at ?? null}
      refreshProgress={!demo}
      initialDonations={demo ? demoDonations() : donations ?? []}
      subtitle={null}
      isLive={settings?.is_live ?? true}
      pausedMessage={settings?.paused_message ?? null}
      showLiveFeed={settings?.show_live_feed !== false}
      projectImageUrl={settings?.project_image_url || null}
      org={resolveController(settings?.privacy_policy)}
      inviteCode={cleanInviteCode(searchParams.ref)}
    />
    </TranslationProvider>
  );
}
