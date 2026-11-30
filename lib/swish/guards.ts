import { createHash, randomBytes } from 'node:crypto';

/** Sliding-window limiter, in memory (per server instance), like the registration endpoint. */
export function createRateLimiter(limit: number, windowMs: number, now: () => number = Date.now) {
  const hits = new Map<string, number[]>();
  return (key: string) => {
    const t = now();
    const recent = (hits.get(key) ?? []).filter(x => t - x < windowMs);
    recent.push(t);
    hits.set(key, recent);
    if (hits.size > 5000) for (const [k, v] of hits) if (v.every(x => t - x >= windowMs)) hits.delete(k);
    return recent.length > limit;
  };
}

/** Browser POSTs carry Origin. Require it, and require it to be our own site. */
export function isSameOrigin(origin: string | null, host: string | null, siteUrl?: string) {
  if (!origin) return false;
  let o: URL;
  try { o = new URL(origin); } catch { return false; }
  if (host && o.host === host) return true;
  try { return !!siteUrl && o.origin === new URL(siteUrl).origin; } catch { return false; }
}

export const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');
export const newSessionId = () => randomBytes(32).toString('hex');
export const newCallbackIdentifier = () => randomBytes(24).toString('hex');

const REF_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** Short payeePaymentReference, e.g. D7K2QX9M (alphanumeric, no look-alike characters). */
export function newPaymentReference(length = 8) {
  return [...randomBytes(length)].map(b => REF_CHARS[b % REF_CHARS.length]).join('');
}

/** Cloudflare Turnstile. Without a secret it is only skipped in the Swish test environment. */
export async function verifyTurnstile(
  token: string | undefined, ip: string,
  options: { secret?: string; swishEnv: string; fetchFn?: typeof fetch }
): Promise<boolean> {
  if (!options.secret) return options.swishEnv === 'test';
  if (!token) return false;
  try {
    const res = await (options.fetchFn ?? fetch)('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret: options.secret, response: token, ...(ip !== 'unknown' ? { remoteip: ip } : {}) })
    });
    return ((await res.json()) as { success?: boolean }).success === true;
  } catch { return false; }
}

/** Cookie holding a random browser-session id (only its sha256 is stored in the database). */
export const SESSION_COOKIE = 'swish_session';
export const SESSION_COOKIE_OPTIONS = { httpOnly: true, secure: true, sameSite: 'lax', path: '/api/swish', maxAge: 3600 } as const;
export const isSessionId = (v: string | undefined): v is string => !!v && /^[0-9a-f]{64}$/.test(v);
