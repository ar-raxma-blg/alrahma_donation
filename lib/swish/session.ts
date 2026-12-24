import crypto from 'crypto';

// Anonymous device/session id for rate limiting M-commerce (no phone number to limit on). It is a random id
// signed with an HMAC, so it can't be forged or enumerated; it identifies a browser, not a person. The limit
// is per session; clearing cookies gets a fresh session, which is why the per-IP limit stays as a second layer.
export const SESSION_COOKIE = 'swish_sid';
export const SESSION_MAX_STARTS = 3;
export const SESSION_WINDOW_MS = 10 * 60_000;
export const IP_MAX = 100;                 // generous: a whole mosque on one Wi-Fi at an event
export const IP_WINDOW_MS = 10 * 60_000;
export const SESSION_COOKIE_MAX_AGE_S = 30 * 24 * 3600;

type Env = Record<string, string | undefined>;
const key = (env: Env) => crypto.createHmac('sha256', env.SWISH_SESSION_SECRET || env.SUPABASE_SECRET_KEY || '').update('swish-session-v1').digest();
const sign = (id: string, env: Env) => crypto.createHmac('sha256', key(env)).update(id).digest('base64url');

export function newSessionCookie(env: Env = process.env): { id: string; value: string } {
  const id = crypto.randomBytes(16).toString('base64url');
  return { id, value: `${id}.${sign(id, env)}` };
}

/** The session id if the cookie carries a valid signature, else null. */
export function readSession(value: string | undefined | null, env: Env = process.env): string | null {
  if (!value) return null;
  const [id, sig, extra] = value.split('.');
  if (!id || !sig || extra !== undefined || !/^[A-Za-z0-9_-]{16,32}$/.test(id)) return null;
  const a = Buffer.from(sig), b = Buffer.from(sign(id, env));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? id : null;
}

/** What is stored: a hash, never the id itself. Prefixed so it can never equal a phone-number hash. */
export const sessionHash = (id: string) => crypto.createHash('sha256').update(`sid:${id}`).digest('hex');

export const sessionCookieOptions = (env: Env = process.env) => ({
  httpOnly: true, secure: env.NODE_ENV === 'production', sameSite: 'lax' as const, path: '/api/swish', maxAge: SESSION_COOKIE_MAX_AGE_S
});

/** Best-effort sliding-window counter (per server instance). Records the hit and says whether the limit is exceeded. */
export function createLimiter(now: () => number = Date.now) {
  const hits = new Map<string, number[]>();
  return (key: string, max: number, windowMs: number) => {
    const t = now();
    const recent = (hits.get(key) ?? []).filter(x => t - x < windowMs);
    recent.push(t); hits.set(key, recent);
    return recent.length > max;
  };
}
