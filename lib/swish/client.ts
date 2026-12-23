import https from 'https';
import { createSwishAgent, swishBaseUrl } from '@/lib/swish-commerce';

export class SwishError extends Error {
  constructor(public status: number, public errorCode?: string) { super(`Swish error ${status} ${errorCode ?? ''}`.trim()); }
}

let agent: https.Agent | undefined;
const getAgent = () => (agent ??= createSwishAgent());

export type PaymentRequest = {
  payeePaymentReference: string; callbackUrl: string; callbackIdentifier: string;
  payeeAlias: string; amount: string; currency: 'SEK'; message: string; payerAlias?: string;
};

// The ONLY place a Swish payment request is created. Call it only from the donate route (a real button click).
export function createPaymentRequest(instructionId: string, body: PaymentRequest): Promise<{ token?: string; location?: string }> {
  const payload = JSON.stringify(body);
  const url = new URL(`${swishBaseUrl()}/v2/paymentrequests/${instructionId}`);
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'PUT', agent: getAgent(), timeout: 15000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
    }, res => {
      let data = '';
      res.on('data', c => (data += c));
      res.on('end', () => {
        if (res.statusCode === 201) {
          const token = res.headers['paymentrequesttoken'];
          return resolve({ token: Array.isArray(token) ? token[0] : token, location: res.headers.location });
        }
        let code: string | undefined;
        try { code = JSON.parse(data)?.[0]?.errorCode; } catch {}
        reject(new SwishError(res.statusCode ?? 0, code));
      });
    });
    req.on('timeout', () => req.destroy(new SwishError(0, 'TIMEOUT')));
    req.on('error', e => { if (!(e instanceof SwishError)) console.error('[swish] network error', (e as NodeJS.ErrnoException).code, e.message); reject(e instanceof SwishError ? e : new SwishError(0, 'NETWORK')); });
    req.end(payload);
  });
}

export type PaymentStatus = { id: string; status: string; amount?: string | number; currency?: string; paymentReference?: string; errorCode?: string };

// Source of truth for a payment. Callback bodies are never trusted; this GET over mTLS decides.
export function getPaymentRequest(instructionId: string): Promise<PaymentStatus> {
  const url = new URL(`${swishBaseUrl()}/v1/paymentrequests/${instructionId}`);
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'GET', agent: getAgent(), timeout: 15000 }, res => {
      let data = '';
      res.on('data', c => (data += c));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new SwishError(res.statusCode ?? 0));
        try { resolve(JSON.parse(data)); } catch { reject(new SwishError(0, 'BAD_JSON')); }
      });
    });
    req.on('timeout', () => req.destroy(new SwishError(0, 'TIMEOUT')));
    req.on('error', e => { if (!(e instanceof SwishError)) console.error('[swish] network error', (e as NodeJS.ErrnoException).code, e.message); reject(e instanceof SwishError ? e : new SwishError(0, 'NETWORK')); });
    req.end();
  });
}
