// Real money must only flow through the public custom domain. Vercel Deployment Protection answers 401 to
// Swish's callback on previews (and can on *.vercel.app), so a payment would be taken but never confirmed.
export type GuardEnv = { SWISH_ENV?: string; VERCEL_ENV?: string };

/** Returns a log-only reason (no secrets, no values beyond the host) when a production Swish payment must be refused, else null. */
export function swishProductionBlock(env: GuardEnv, callbackBaseUrl: string): string | null {
  if (env.SWISH_ENV !== 'production') return null;
  if (env.VERCEL_ENV !== 'production') {
    return `SWISH_ENV=production är bara tillåtet i Vercel Production (VERCEL_ENV är ${env.VERCEL_ENV ? `'${env.VERCEL_ENV}'` : 'inte satt'}). Använd SWISH_ENV=test på preview/lokalt.`;
  }
  let host = '';
  try { host = new URL(callbackBaseUrl).hostname.toLowerCase(); } catch { /* invalid URL is caught below */ }
  if (!host) return 'Callback-adressen (CALLBACK_BASE_URL) är ogiltig; riktiga Swish-betalningar kräver den egna domänen.';
  if (host === 'vercel.app' || host.endsWith('.vercel.app')) {
    return `Callback-adressen (${host}) är en vercel.app-adress; riktiga Swish-betalningar måste använda den egna domänen (CALLBACK_BASE_URL).`;
  }
  return null;
}
