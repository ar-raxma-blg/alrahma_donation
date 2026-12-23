// Diagnostics for the Swish create flow. Names, codes and booleans only: never a certificate, key, passphrase,
// full phone number or personnummer.

/** 46701234567 -> *********67 (everything but the last two digits masked). */
export function maskAlias(alias?: string | null): string | null {
  if (!alias) return null;
  const s = String(alias);
  return '*'.repeat(Math.max(s.length - 2, 0)) + s.slice(-2);
}

export function safeHost(url?: string | null): string | null {
  try { return url ? new URL(url).host : null; } catch { return 'invalid-url'; }
}

/** Swish error bodies are an array of { errorCode, errorMessage, additionalInformation }. Keeps code + message only. */
export function pickSwishErrors(body: unknown): { errorCode?: string; errorMessage?: string }[] | undefined {
  if (!Array.isArray(body)) return undefined;
  const out = body.slice(0, 5).map((e: any) => ({
    errorCode: typeof e?.errorCode === 'string' ? e.errorCode.slice(0, 40) : undefined,
    errorMessage: typeof e?.errorMessage === 'string' ? e.errorMessage.slice(0, 200) : undefined
  }));
  return out.length ? out : undefined;
}

export type SwishFailureInput = {
  err?: unknown; reason?: string; callbackUrl?: string | null; payerAlias?: string | null;
  env?: Record<string, string | undefined>;
};

/** The object logged as `[swish] create failed`. */
export function swishFailureContext({ err, reason, callbackUrl, payerAlias, env = process.env }: SwishFailureInput) {
  const e = err as any;
  return {
    ...(reason ? { reason } : {}),
    httpStatus: typeof e?.status === 'number' && e.status > 0 ? e.status : undefined,
    swishErrors: e?.swishErrors,
    tlsCode: e?.tlsCode ?? e?.code,
    errMessage: e?.detail ?? e?.message,
    swishEnv: env.SWISH_ENV,
    vercelEnv: env.VERCEL_ENV,
    hasCert: !!(env.SWISH_CERT_PEM_BASE64 || env.SWISH_PFX_BASE64),
    hasPassphrase: !!env.SWISH_KEY_PASSPHRASE,
    hasCa: !!env.SWISH_CA_PEM_BASE64,
    payeeAliasSet: !!env.SWISH_PAYEE_ALIAS,
    callbackHost: safeHost(callbackUrl),
    payerAliasMasked: maskAlias(payerAlias)
  };
}

export function logSwishFailure(input: SwishFailureInput) {
  console.error('[swish] create failed', swishFailureContext(input));
}
