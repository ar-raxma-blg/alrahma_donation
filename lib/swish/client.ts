import 'server-only';
import tls from 'node:tls';
import { Agent, request as undiciRequest } from 'undici';
import { getSwishConfig, type SwishConfig } from './config';
import { certificateInfo, warnCertificateExpiry } from './cert';

// Node runtime only (mutual TLS). One Agent is reused for every call.

/** Every Swish path lives here, so a version change is a one-line edit. v2 wherever Swish offers it. */
export const SWISH_ENDPOINTS = {
  createPaymentRequest: { method: 'PUT', template: '/v2/paymentrequests/{id}' },
  getPaymentRequest: { method: 'GET', template: '/v1/paymentrequests/{id}' },
  createRefund: { method: 'PUT', template: '/v2/refunds/{id}' }
} as const;
export const SWISH_QR_ENDPOINT = 'https://mpc.getswish.net/qrg-swish/api/v1/commerce';

const INSTRUCTION_ID = /^[0-9A-F]{32}$/;
export const UNAVAILABLE_MESSAGE = 'Swish är tillfälligt överbelastat. Försök igen om en stund.';
export const GENERIC_MESSAGE = 'Betalningen kunde inte startas. Försök igen.';
// Add Swish's own "cannot process right now" error code(s) here once confirmed against the MSS docs.
const OVERLOAD_ERROR_CODES = new Set<string>();

export interface SwishErrorItem { errorCode?: string; errorMessage?: string; additionalInformation?: string }
export type SwishErrorKind = 'unavailable' | 'not_found' | 'rejected' | 'network' | 'unexpected';

/** Typed provider error. Never show `message`, `errors` or `status` to donors; use `publicMessage`. */
export class SwishError extends Error {
  constructor(public readonly kind: SwishErrorKind, public readonly status?: number, public readonly errors: SwishErrorItem[] = []) {
    super(`Swish ${kind}${status ? ` (HTTP ${status})` : ''}${errors.length ? `: ${errors.map(e => e.errorCode ?? '?').join(', ')}` : ''}`);
    this.name = 'SwishError';
  }
  get errorCodes() { return this.errors.map(e => e.errorCode).filter((c): c is string => !!c); }
  get publicMessage() { return this.kind === 'unavailable' ? UNAVAILABLE_MESSAGE : GENERIC_MESSAGE; }
}

// ------------------------------------------------------------ deprecation
export interface DeprecationWarning { endpoint: string; deprecation?: string; sunset?: string; link?: string; seenAt: string }
const warnings = new Map<string, DeprecationWarning>();
const loggedOn = new Map<string, string>();

/** Swish signals planned shutdowns with Deprecation, Sunset and Link headers. Logged once per day per endpoint. */
export function checkDeprecation(endpoint: string, headers: Record<string, string | string[] | undefined>, now = new Date(), log: (m: string) => void = console.warn) {
  const pick = (name: string) => { const v = headers[name]; return Array.isArray(v) ? v.join(', ') : v; };
  const deprecation = pick('deprecation'), sunset = pick('sunset'), link = pick('link');
  if (!deprecation && !sunset) return;
  const day = now.toISOString().slice(0, 10);
  warnings.set(endpoint, { endpoint, deprecation, sunset, link, seenAt: now.toISOString() });
  if (loggedOn.get(endpoint) === day) return;
  loggedOn.set(endpoint, day);
  log(`Swish endpoint deprecated: ${endpoint} sunset=${sunset ?? 'unknown'} link=${link ?? 'none'}`);
}
/** For the Kopplingar page. In-memory: per server instance. */
export const getDeprecationWarnings = () => [...warnings.values()];

// ----------------------------------------------------------------- client
type Headers = Record<string, string | string[] | undefined>;
export type SwishRequestFn = (url: string, options: { method: string; headers: Record<string, string>; body?: string; dispatcher?: unknown }) =>
  Promise<{ statusCode: number; headers: Headers; body: { text(): Promise<string> } }>;

export interface PaymentRequestBody {
  payeePaymentReference: string;
  callbackUrl: string;
  payeeAlias: string;
  amount: string;
  currency: 'SEK';
  message: string;
  callbackIdentifier: string;
  /** E-commerce only (pushes the request to that phone). We use M-commerce, so leave unset. */
  payerAlias?: string;
}
export interface PaymentRequestStatus {
  id: string;
  status: 'CREATED' | 'PAID' | 'DECLINED' | 'ERROR' | 'CANCELLED';
  paymentReference?: string;
  amount?: number | string;
  [key: string]: unknown;
}

export function createSwishClient(options: { config: SwishConfig; requestFn?: SwishRequestFn; baseUrl?: string; now?: () => Date; log?: (m: string) => void }) {
  const { config } = options;
  const now = options.now ?? (() => new Date());
  const baseUrl = options.baseUrl ?? config.baseUrl;
  let agent: Agent | null = null;
  const getAgent = () => agent ??= new Agent({
    connect: {
      cert: config.cert, key: config.key, passphrase: config.passphrase,
      ca: config.ca ? [...tls.rootCertificates, config.ca] : undefined,
      minVersion: 'TLSv1.2', timeout: 10_000
    },
    headersTimeout: 15_000, bodyTimeout: 15_000
  });

  async function call(endpoint: { method: string; template: string }, id: string, body?: unknown) {
    const label = `${endpoint.method} ${endpoint.template}`;
    const requestFn = options.requestFn ?? (undiciRequest as unknown as SwishRequestFn);
    let res;
    try {
      res = await requestFn(`${baseUrl}${endpoint.template.replace('{id}', encodeURIComponent(id))}`, {
        method: endpoint.method,
        headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        dispatcher: options.requestFn ? undefined : getAgent()
      });
    } catch {
      throw new SwishError('network');
    }
    checkDeprecation(label, res.headers, now(), options.log);
    const text = await res.body.text().catch(() => '');
    let json: unknown = null;
    if (text) { try { json = JSON.parse(text); } catch { json = null; } }
    if (res.statusCode >= 200 && res.statusCode < 300) return { status: res.statusCode, headers: res.headers, json };
    const errors = (Array.isArray(json) ? json : []).map(e => ({ errorCode: e?.errorCode, errorMessage: e?.errorMessage, additionalInformation: e?.additionalInformation })) as SwishErrorItem[];
    const overloaded = res.statusCode >= 500 || res.statusCode === 429 || errors.some(e => e.errorCode && OVERLOAD_ERROR_CODES.has(e.errorCode));
    throw new SwishError(overloaded ? 'unavailable' : res.statusCode === 404 ? 'not_found' : res.statusCode >= 400 ? 'rejected' : 'unexpected', res.statusCode, errors);
  }

  const header = (h: Headers, name: string) => { const v = h[name]; return (Array.isArray(v) ? v[0] : v) ?? null; };

  return {
    /** PUT /v2/paymentrequests/{id}. Swish answers 201 with Location and (M-commerce) PaymentRequestToken. */
    async createPaymentRequest(instructionId: string, body: PaymentRequestBody) {
      if (!INSTRUCTION_ID.test(instructionId)) throw new RangeError('Invalid instruction id');
      const res = await call(SWISH_ENDPOINTS.createPaymentRequest, instructionId, body);
      if (res.status !== 201) throw new SwishError('unexpected', res.status);
      const location = header(res.headers, 'location');
      return { id: location ? location.split('/').pop()! : instructionId, location, token: header(res.headers, 'paymentrequesttoken') };
    },
    /** GET /v1/paymentrequests/{id}. The only trustworthy source of a payment's status. */
    async getPaymentRequest(id: string): Promise<PaymentRequestStatus> {
      const res = await call(SWISH_ENDPOINTS.getPaymentRequest, id);
      const json = res.json as PaymentRequestStatus | null;
      if (!json || typeof json.status !== 'string') throw new SwishError('unexpected', res.status);
      return json;
    },
    config
  };
}

let singleton: ReturnType<typeof createSwishClient> | null = null;
/** Lazy: validates config and checks the certificate expiry the first time Swish is used. */
export function getSwishClient() {
  if (!singleton) {
    const config = getSwishConfig();
    warnCertificateExpiry(certificateInfo(config.cert));
    singleton = createSwishClient({ config });
  }
  return singleton;
}
