// M-commerce (Swish app switch). Pure helpers shared by the donate form, the status page and the tests.
// The PaymentRequestToken is a one-time credential for opening the Swish app: it goes from the server to the
// donor's own browser in the donate response and nowhere else. Never log it, never store it, never put it in a URL
// we control (only in the swish:// link).

export type Device = 'desktop' | 'mobile' | 'inapp';

// In-app browsers (Instagram, Facebook, Messenger, TikTok, Snapchat, ...) block or swallow custom URL schemes.
const IN_APP = /FBAN|FBAV|FB_IAB|FBIOS|Instagram|Messenger|MessengerLite|Snapchat|TikTok|musical_ly|BytedanceWebview|Twitter|LinkedInApp|Line\/|Pinterest|; wv\)/i;
const MOBILE = /iPhone|iPad|iPod|Android/i;

export function detectDevice(userAgent: string | undefined | null): Device {
  const ua = userAgent ?? '';
  if (!MOBILE.test(ua)) return 'desktop';
  return IN_APP.test(ua) ? 'inapp' : 'mobile';
}

/** Where Swish sends the donor back to. The status comes from our server, never from this URL. */
export const statusPageUrl = (origin: string, id: string) => `${origin.replace(/\/$/, '')}/donera/status?id=${id}`;

export function buildSwishAppUrl(token: string, id: string, origin: string): string {
  return `swish://paymentrequest?token=${encodeURIComponent(token)}&callbackurl=${encodeURIComponent(statusPageUrl(origin, id))}`;
}

/** What the donate route returns for flow 'mcommerce'. Exactly id + token: no payee alias, no number. */
export const mcommerceResponse = (id: string, token: string) => ({ id, token });

// ---------------------------------------------------------------- fallback
export const OPEN_FALLBACK_MS = 4000;
/** A payment-request token is reused for "try again" while younger than this; after it a NEW request is created. */
export const TOKEN_REUSE_MS = 150_000;
export const canReuseToken = (issuedAt: number, now: number) => now >= issuedAt && now - issuedAt < TOKEN_REUSE_MS;

export type FallbackEnv = {
  isVisible: () => boolean;
  /** Subscribes to "page left the foreground" (visibilitychange to hidden, pagehide). Returns an unsubscribe. */
  onHidden: (cb: () => void) => () => void;
  setTimer: (cb: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
};

/**
 * Call right after navigating to swish://. If the app opened, the page goes to the background (onHidden) and we do
 * nothing. If the page is still visible after `delayMs`, the app did not open: call onFallback once.
 * Returns a cancel function.
 */
export function armOpenFallback(env: FallbackEnv, onFallback: () => void, delayMs = OPEN_FALLBACK_MS): () => void {
  let done = false;
  let unsub: () => void = () => {};
  let handle: unknown;
  const finish = () => { done = true; unsub(); env.clearTimer(handle); };
  unsub = env.onHidden(finish);
  handle = env.setTimer(() => {
    if (done) return;
    finish();
    if (env.isVisible()) onFallback();
  }, delayMs);
  return () => { if (!done) finish(); };
}

// ------------------------------------------------------------------ polling
// Backoff: an immediate check, then 2 s, 3 s, 5 s, then every 10 s. Paused while the tab is hidden; coming back
// (visibilitychange / pageshow) checks at once and restarts the schedule. Gives up after 3 minutes.
export const POLL_DELAYS_MS = [2000, 3000, 5000];
export const POLL_STEADY_MS = 10_000;
export const POLL_MAX_MS = 3 * 60 * 1000;
export const pollDelay = (attempt: number) => POLL_DELAYS_MS[attempt] ?? POLL_STEADY_MS;

export type PollEnv = {
  isVisible: () => boolean;
  /** Subscribes to the page becoming visible (true) or hidden (false). Returns an unsubscribe. */
  onVisibility: (cb: (visible: boolean) => void) => () => void;
  setTimer: (cb: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  now: () => number;
};

/**
 * `check(elapsedMs)` asks OUR server and resolves true when the status is final. After `maxMs` it is called one last
 * time (elapsed >= maxMs) and polling stops. Returns a stop function.
 */
export function startPolling(env: PollEnv, check: (elapsedMs: number) => Promise<boolean>, maxMs = POLL_MAX_MS): () => void {
  const startedAt = env.now();
  let stopped = false, inflight = false, attempt = 0;
  let handle: unknown;
  const stop = () => { stopped = true; env.clearTimer(handle); off(); };
  const run = async () => {
    if (stopped || inflight) return;
    env.clearTimer(handle);
    inflight = true;
    let done = false;
    try { done = await check(env.now() - startedAt); } catch { /* network blip: keep going */ }
    inflight = false;
    if (stopped) return;
    const remaining = maxMs - (env.now() - startedAt);
    if (done || remaining <= 0) return stop();
    if (!env.isVisible()) return; // paused: the visibility handler resumes
    handle = env.setTimer(run, Math.min(pollDelay(attempt++), remaining));
  };
  const off = env.onVisibility(visible => {
    if (stopped) return;
    if (!visible) { env.clearTimer(handle); return; }
    attempt = 0; void run();
  });
  if (env.isVisible()) void run();
  return stop;
}

// ------------------------------------------------------------------ status
export type StatusView = 'paid' | 'cancelled' | 'declined' | 'waiting' | 'unconfirmed';

/** Maps the server's swish_payments.status. 'unconfirmed' = still pending after we stopped polling. */
export function statusView(serverStatus: string | undefined | null, elapsedMs: number): StatusView {
  if (serverStatus === 'confirmed') return 'paid';
  if (serverStatus === 'cancelled') return 'cancelled';
  if (serverStatus === 'failed') return 'declined';
  return elapsedMs >= POLL_MAX_MS ? 'unconfirmed' : 'waiting';
}
export const isFinal = (v: StatusView) => v === 'paid' || v === 'cancelled' || v === 'declined';

// ------------------------------------------------------------ browser glue
// Only called from client components, inside event handlers or effects.
const timers = {
  setTimer: (cb: () => void, ms: number): unknown => window.setTimeout(cb, ms),
  clearTimer: (h: unknown) => window.clearTimeout(h as number)
};
export const browserFallbackEnv = (): FallbackEnv => ({
  isVisible: () => document.visibilityState === 'visible',
  onHidden: cb => {
    const onVis = () => { if (document.visibilityState === 'hidden') cb(); };
    document.addEventListener('visibilitychange', onVis); window.addEventListener('pagehide', cb);
    return () => { document.removeEventListener('visibilitychange', onVis); window.removeEventListener('pagehide', cb); };
  },
  ...timers
});
export const browserPollEnv = (): PollEnv => ({
  isVisible: () => document.visibilityState === 'visible',
  onVisibility: cb => {
    const onVis = () => cb(document.visibilityState === 'visible');
    const onShow = () => cb(true); // back/forward cache restore
    document.addEventListener('visibilitychange', onVis); window.addEventListener('pageshow', onShow);
    return () => { document.removeEventListener('visibilitychange', onVis); window.removeEventListener('pageshow', onShow); };
  },
  now: () => Date.now(),
  ...timers
});

/** One cheap read of OUR status route. Never asks Swish from the browser. */
export async function fetchServerStatus(id: string): Promise<string | undefined> {
  try {
    const res = await fetch(`/api/swish/status/${id}`, { cache: 'no-store' });
    return res.ok ? (await res.json()).status : undefined;
  } catch { return undefined; }
}
