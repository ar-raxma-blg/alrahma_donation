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
