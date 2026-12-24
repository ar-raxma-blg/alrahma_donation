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
export const OPEN_FALLBACK_MS = 2000;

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

// ------------------------------------------------------------------ status
export const POLL_INTERVAL_MS = 4000;      // 3-5 s
export const POLL_MAX_MS = 3 * 60 * 1000;  // stop after 3 minutes

export type StatusView = 'paid' | 'cancelled' | 'declined' | 'waiting' | 'unconfirmed';

/** Maps the server's swish_payments.status. 'unconfirmed' = still pending after we stopped polling. */
export function statusView(serverStatus: string | undefined | null, elapsedMs: number): StatusView {
  if (serverStatus === 'confirmed') return 'paid';
  if (serverStatus === 'cancelled') return 'cancelled';
  if (serverStatus === 'failed') return 'declined';
  return elapsedMs >= POLL_MAX_MS ? 'unconfirmed' : 'waiting';
}
export const isFinal = (v: StatusView) => v === 'paid' || v === 'cancelled' || v === 'declined';
