import { z } from 'zod';

// Swish Commerce configuration, validated lazily: nothing here runs unless the
// integration is switched on. Errors name the variable, never its value.

export const SWISH_BASE_URLS = {
  test: 'https://mss.cpc.getswish.net/swish-cpcapi/api',
  production: 'https://cpc.getswish.net/swish-cpcapi/api'
} as const;

export type SwishEnv = keyof typeof SWISH_BASE_URLS;

export class SwishConfigError extends Error {
  constructor(public readonly variables: string[]) {
    super(`Invalid Swish configuration. Check these environment variables: ${variables.join(', ')}`);
    this.name = 'SwishConfigError';
  }
}

type Env = Record<string, string | undefined>;

export function swishEnabled(env: Env = process.env) {
  return env.INTEGRATION_SWISH_COMMERCE === 'true';
}

const decodePem = (value: string) => Buffer.from(value, 'base64').toString('utf8');
const pemBase64 = (label: RegExp) => z.string().min(1).refine(v => label.test(decodePem(v)), 'not a base64-encoded PEM');

const schema = z.object({
  SWISH_ENV: z.enum(['test', 'production']),
  // 10 digits: the Swish number (test payee 1234679304, production: our Swish Handel number).
  SWISH_PAYEE_ALIAS: z.string().regex(/^\d{10}$/, 'must be 10 digits'),
  SWISH_CERT_PEM_BASE64: pemBase64(/-----BEGIN CERTIFICATE-----/),
  SWISH_KEY_PEM_BASE64: pemBase64(/-----BEGIN [A-Z ]*PRIVATE KEY-----/),
  SWISH_KEY_PASSPHRASE: z.string().optional(),
  SWISH_CA_PEM_BASE64: z.string().optional(),
  SWISH_CALLBACK_PATH_TOKEN: z.string().regex(/^[A-Za-z0-9_-]{32,}$/, 'at least 32 URL-safe characters'),
  CALLBACK_BASE_URL: z.string().optional(),
  NEXT_PUBLIC_SITE_URL: z.string().optional()
});

export interface SwishConfig {
  env: SwishEnv;
  baseUrl: string;
  payeeAlias: string;
  cert: string;
  key: string;
  passphrase?: string;
  /** Swish's own root CA. Needed for MSS only; production uses a public CA. */
  ca?: string;
  callbackPathToken: string;
  /** HTTPS origin Swish will call back, without trailing slash. */
  callbackBaseUrl: string;
}

const emptyToUndefined = (env: Env) => Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v === '' ? undefined : v]));

/** Pure and testable. Throws SwishConfigError listing variable names only. */
export function loadSwishConfig(env: Env = process.env): SwishConfig {
  const parsed = schema.safeParse(emptyToUndefined(env));
  const bad = new Set<string>();
  if (!parsed.success) for (const issue of parsed.error.issues) bad.add(String(issue.path[0] ?? 'unknown'));
  if (!parsed.success) throw new SwishConfigError([...bad]);
  const v = parsed.data;

  if (v.SWISH_ENV === 'test' && !v.SWISH_CA_PEM_BASE64) bad.add('SWISH_CA_PEM_BASE64');
  if (v.SWISH_CA_PEM_BASE64 && !/-----BEGIN CERTIFICATE-----/.test(decodePem(v.SWISH_CA_PEM_BASE64))) bad.add('SWISH_CA_PEM_BASE64');
  const origin = v.CALLBACK_BASE_URL ?? v.NEXT_PUBLIC_SITE_URL;
  let callbackBaseUrl = '';
  try {
    const url = new URL(origin ?? '');
    if (url.protocol !== 'https:') throw new Error('https required');
    callbackBaseUrl = url.origin;
  } catch { bad.add(v.CALLBACK_BASE_URL ? 'CALLBACK_BASE_URL' : 'NEXT_PUBLIC_SITE_URL'); }
  if (bad.size) throw new SwishConfigError([...bad]);

  return {
    env: v.SWISH_ENV,
    baseUrl: SWISH_BASE_URLS[v.SWISH_ENV],
    payeeAlias: v.SWISH_PAYEE_ALIAS,
    cert: decodePem(v.SWISH_CERT_PEM_BASE64),
    key: decodePem(v.SWISH_KEY_PEM_BASE64),
    passphrase: v.SWISH_KEY_PASSPHRASE,
    ca: v.SWISH_CA_PEM_BASE64 ? decodePem(v.SWISH_CA_PEM_BASE64) : undefined,
    callbackPathToken: v.SWISH_CALLBACK_PATH_TOKEN,
    callbackBaseUrl
  };
}

let cached: SwishConfig | null = null;
/** Validated once per process, only when first needed. */
export function getSwishConfig(): SwishConfig {
  if (!swishEnabled()) throw new Error('Swish is disabled (INTEGRATION_SWISH_COMMERCE is not true).');
  return (cached ??= loadSwishConfig());
}
