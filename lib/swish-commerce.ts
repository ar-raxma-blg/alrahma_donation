import https from 'https';
import { certificateInfo, warnCertificateExpiry } from '@/lib/swish/cert';

// Server-side only. Never send secrets to the browser.
export function swishCommerceReady(): boolean {
  return process.env.INTEGRATION_SWISH_COMMERCE === 'true';
}

export const SWISH_BASE_URLS = {
  test: 'https://mss.cpc.getswish.net/swish-cpcapi/api',
  production: 'https://cpc.getswish.net/swish-cpcapi/api',
} as const;

export function swishBaseUrl(): string {
  return process.env.SWISH_ENV === 'production' ? SWISH_BASE_URLS.production : SWISH_BASE_URLS.test;
}

const b64 = (name: string) => {
  const v = process.env[name];
  return v ? Buffer.from(v, 'base64') : undefined;
};

// mTLS agent: either PKCS#12 (SWISH_PFX_BASE64) or PEM cert + key. CA is Swish's root.
export function createSwishAgent(): https.Agent {
  const ca = b64('SWISH_CA_PEM_BASE64');
  const passphrase = process.env.SWISH_KEY_PASSPHRASE || undefined;
  const pfx = b64('SWISH_PFX_BASE64');
  if (pfx) return new https.Agent({ pfx, passphrase, ca, minVersion: 'TLSv1.2' });
  const cert = b64('SWISH_CERT_PEM_BASE64');
  const key = b64('SWISH_KEY_PEM_BASE64');
  if (!cert || !key) throw new Error('Swish client certificate is not configured');
  // The certificate is valid for 5 years and easy to forget: log at 90, 30 and 7 days before expiry.
  try { warnCertificateExpiry(certificateInfo(cert.toString('utf8'))); } catch { /* not a readable PEM: the TLS handshake will report it */ }
  return new https.Agent({ cert, key, passphrase, ca, minVersion: 'TLSv1.2' });
}

// Names + reasons only, never values. Empty array = config looks usable.
export function swishConfigIssues(baseUrl?: string): string[] {
  const issues: string[] = [];
  const env = process.env;
  const isProd = env.SWISH_ENV === 'production';
  if (env.SWISH_ENV !== 'production' && env.SWISH_ENV !== 'test') issues.push(`SWISH_ENV måste vara 'test' eller 'production' (är ${env.SWISH_ENV ? 'ogiltigt' : 'inte satt'}; test används som standard)`);
  if (!/^\d{10}$/.test(env.SWISH_PAYEE_ALIAS ?? '')) issues.push('SWISH_PAYEE_ALIAS saknas eller är inte ett 10-siffrigt Swish-nummer');
  const token = env.SWISH_CALLBACK_PATH_TOKEN ?? '';
  if (!token) issues.push('SWISH_CALLBACK_PATH_TOKEN saknas');
  else if (token.length < 32 || !/^[A-Za-z0-9_-]+$/.test(token)) issues.push('SWISH_CALLBACK_PATH_TOKEN ska vara minst 32 URL-säkra tecken (A-Z a-z 0-9 _ -)');
  const pemOk = (name: string, marker: RegExp) => {
    const v = env[name];
    if (!v) { issues.push(`${name} saknas`); return; }
    const txt = Buffer.from(v, 'base64').toString('utf8');
    if (!marker.test(txt)) issues.push(`${name} är inte base64 av en PEM-fil (saknar -----BEGIN-rad; kodad med radbrytningar eller fel fil?)`);
    return txt;
  };
  if (env.SWISH_PFX_BASE64) {
    if (Buffer.from(env.SWISH_PFX_BASE64, 'base64').length < 100) issues.push('SWISH_PFX_BASE64 verkar inte vara en giltig base64-kodad .p12/.pfx');
  } else {
    pemOk('SWISH_CERT_PEM_BASE64', /-----BEGIN CERTIFICATE-----/);
    const key = pemOk('SWISH_KEY_PEM_BASE64', /-----BEGIN [A-Z ]*PRIVATE KEY-----/);
    if (key && /ENCRYPTED/.test(key) && !env.SWISH_KEY_PASSPHRASE) issues.push('SWISH_KEY_PEM_BASE64 är krypterad men SWISH_KEY_PASSPHRASE saknas');
  }
  if (env.SWISH_PFX_BASE64 && !env.SWISH_KEY_PASSPHRASE) issues.push('SWISH_KEY_PASSPHRASE saknas (behövs oftast för PFX)');
  if (!isProd) {
    if (!env.SWISH_CA_PEM_BASE64) issues.push('SWISH_CA_PEM_BASE64 saknas (Swishs TLS-rotcertifikat krävs i testmiljön)');
    else if (!/-----BEGIN CERTIFICATE-----/.test(Buffer.from(env.SWISH_CA_PEM_BASE64, 'base64').toString('utf8'))) issues.push('SWISH_CA_PEM_BASE64 är inte base64 av en PEM-fil');
  }
  const site = baseUrl ?? env.CALLBACK_BASE_URL ?? env.NEXT_PUBLIC_SITE_URL ?? '';
  if (!site) issues.push('CALLBACK_BASE_URL/NEXT_PUBLIC_SITE_URL saknas');
  else if (!/^https:\/\//.test(site)) issues.push('Callback-adressen måste vara https och nåbar från internet (inte localhost); Swish kan annars inte bekräfta betalningen');
  else if (/localhost|127\.0\.0\.1/.test(site)) issues.push('Callback-adressen pekar på localhost; använd en tunnel (t.ex. cloudflared/ngrok)');
  return issues;
}

export function logSwishConfigIssues(baseUrl?: string): string[] {
  const issues = swishConfigIssues(baseUrl);
  if (issues.length) console.error(`[swish] konfigurationsproblem (${process.env.SWISH_ENV ?? 'test'}):\n - ` + issues.join('\n - '));
  return issues;
}
