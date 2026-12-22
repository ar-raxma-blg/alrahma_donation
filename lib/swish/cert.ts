import { X509Certificate } from 'node:crypto';

// The Swish client certificate is valid for 5 years, so renewal is easy to forget.
export type ExpiryLevel = 'expired' | '7' | '30' | '90';
export interface CertificateInfo { notAfter: Date; daysLeft: number; level: ExpiryLevel | null }

export function expiryLevel(daysLeft: number): ExpiryLevel | null {
  if (daysLeft < 0) return 'expired';
  if (daysLeft <= 7) return '7';
  if (daysLeft <= 30) return '30';
  if (daysLeft <= 90) return '90';
  return null;
}

/** Reads only the validity date from a PEM certificate. Nothing else is exposed. */
export function certificateInfo(certPem: string, now = new Date()): CertificateInfo {
  const notAfter = new Date(new X509Certificate(certPem).validTo);
  const daysLeft = Math.floor((notAfter.getTime() - now.getTime()) / 86_400_000);
  return { notAfter, daysLeft, level: expiryLevel(daysLeft) };
}

const warnedToday = new Map<string, string>();
/** Warns at 90, 30 and 7 days (and when expired), once per level per day per process. */
export function warnCertificateExpiry(info: CertificateInfo, now = new Date(), log: (message: string) => void = console.warn) {
  if (!info.level) return false;
  const day = now.toISOString().slice(0, 10);
  if (warnedToday.get(info.level) === day) return false;
  warnedToday.set(info.level, day);
  log(info.level === 'expired'
    ? `Swish client certificate EXPIRED on ${info.notAfter.toISOString().slice(0, 10)}. Renew it in Swish Certificate Management.`
    : `Swish client certificate expires in ${info.daysLeft} days (${info.notAfter.toISOString().slice(0, 10)}). Renew it in Swish Certificate Management.`);
  return true;
}
