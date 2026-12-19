import { certificateInfo } from './cert';
import { loadSwishConfig, swishEnabled } from './config';

export type SwishReadiness = { ready: true } | { ready: false; reason: 'disabled' | 'config' | 'certificate_expired' };

/** Can this server take Swish Handel payments? Flag on, config valid, certificate not expired. Secrets never leave. */
export function swishCommerceReadiness(env: Record<string, string | undefined> = process.env, now = new Date()): SwishReadiness {
  if (!swishEnabled(env)) return { ready: false, reason: 'disabled' };
  try {
    const config = loadSwishConfig(env);
    if (certificateInfo(config.cert, now).daysLeft < 0) return { ready: false, reason: 'certificate_expired' };
    return { ready: true };
  } catch { return { ready: false, reason: 'config' }; }
}

/** Layout preview (SWISH_HANDEL_PREVIEW=true): the toggle can be ticked and the form is shown, but it cannot pay. */
export const swishHandelPreview = (env: Record<string, string | undefined> = process.env) => env.SWISH_HANDEL_PREVIEW === 'true';

export const SWISH_NOT_CONFIGURED = 'Swish Handel är inte konfigurerat för den här sajten (certifikat/avtal saknas). Kontakta utvecklaren.';
