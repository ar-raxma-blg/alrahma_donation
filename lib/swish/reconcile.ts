import { timingSafeEqual } from 'node:crypto';
import { SwishError, type PaymentRequestStatus } from './client';
import { sha256Hex } from './guards';
import { mapStatus } from './utils';

// Phases 3 and 4: the callback, the lazy status check and the reconcile job all end up in
// applyStatus(). Pure logic over injected dependencies, so it is testable without Swish or a database.

/** Swish's recommendation: wait for the callback, then retrieve with exponential backoff. */
export const BACKOFF_SECONDS = [10, 20, 40, 80, 160] as const;
export const JITTER = 0.2;
/** A request Swish no longer reports as CREATED after this long is marked expired on our side. */
export const EXPIRE_AFTER_MS = 15 * 60_000;
export const RECONCILE_BATCH = 50;
export const RECONCILE_SPACING_MS = 1_000;

/** Factor in [0.8, 1.2]. */
export const jitterFactor = (random: () => number = Math.random) => 1 - JITTER + random() * 2 * JITTER;
/** Seconds to wait after `checksDone` Swish checks (0 = before the first one). Jitter included. */
export const backoffSeconds = (checksDone: number, random: () => number = Math.random) =>
  BACKOFF_SECONDS[Math.min(checksDone, BACKOFF_SECONDS.length - 1)] * jitterFactor(random);

export interface TxRef { id: string; instruction_id: string; status: string; created_at: string }

export interface ReconcileDeps {
  /** GET /v1/paymentrequests/{id} over mTLS. The only trustworthy source of a status. */
  getStatus(instructionId: string): Promise<PaymentRequestStatus>;
  /** public.confirm_swish_payment. */
  confirm(args: { instructionId: string; externalId: string; paymentReference: string | null; amountKr: number | null; raw: unknown }): Promise<string>;
  /** pending_provider -> failed / cancelled (only if still pending). */
  finish(instructionId: string, state: 'failed' | 'cancelled', reason: string): Promise<void>;
  now(): Date;
  log(message: string): void;
}

/** Applies a status that Swish itself reported (from GET). Never call this with a callback body's status. */
export async function applyStatus(deps: ReconcileDeps, instructionId: string, swish: PaymentRequestStatus, raw: unknown, createdAt?: string) {
  const state = mapStatus(swish.status);
  if (state === 'confirmed') {
    const amount = swish.amount === undefined || swish.amount === null ? null : Number(swish.amount);
    return deps.confirm({
      instructionId, externalId: String(swish.id ?? instructionId),
      paymentReference: typeof swish.paymentReference === 'string' ? swish.paymentReference : null,
      amountKr: amount !== null && Number.isFinite(amount) ? amount : null, raw
    });
  }
  if (state === 'failed' || state === 'cancelled') {
    await deps.finish(instructionId, state, state === 'cancelled' ? 'cancelled_by_swish' : `swish_${swish.status.toLowerCase()}`);
    return state;
  }
  if (createdAt && deps.now().getTime() - Date.parse(createdAt) > EXPIRE_AFTER_MS) {
    await deps.finish(instructionId, 'cancelled', 'expired');
    return 'expired';
  }
  return 'pending';
}

/** One status check for a claimed transaction (see claim_swish_check). Swish errors never throw out of here. */
export async function checkTransaction(deps: ReconcileDeps, tx: TxRef) {
  try {
    const swish = await deps.getStatus(tx.instruction_id);
    return await applyStatus(deps, tx.instruction_id, swish, swish, tx.created_at);
  } catch (e) {
    if (e instanceof SwishError && e.kind === 'not_found' && deps.now().getTime() - Date.parse(tx.created_at) > EXPIRE_AFTER_MS) {
      await deps.finish(tx.instruction_id, 'cancelled', 'expired');
      return 'expired';
    }
    deps.log(`Swish status check failed: ${e instanceof SwishError ? e.kind : 'error'}`);
    return 'error';
  }
}

export interface ClaimDeps extends ReconcileDeps {
  /** public.claim_swish_check: null when nothing is due. */
  claim(transactionId: string, jitter: number): Promise<TxRef | null>;
  dueIds(limit: number): Promise<string[]>;
  sleep(ms: number): Promise<void>;
}

/** Called by the status poll: checks Swish only when the backoff says it is time. */
export async function lazyCheck(deps: ClaimDeps, transactionId: string, random: () => number = Math.random) {
  const tx = await deps.claim(transactionId, jitterFactor(random));
  return tx ? checkTransaction(deps, tx) : null;
}

/** Cron: same backoff, so the cron and the status page never both hammer Swish. */
export async function reconcileDue(deps: ClaimDeps, random: () => number = Math.random) {
  const ids = await deps.dueIds(RECONCILE_BATCH);
  const summary = { due: ids.length, checked: 0, confirmed: 0, expired: 0 };
  let first = true;
  for (const id of ids.slice(0, RECONCILE_BATCH)) {
    const tx = await deps.claim(id, jitterFactor(random));
    if (!tx) continue;
    if (!first) await deps.sleep(RECONCILE_SPACING_MS);
    first = false;
    const result = await checkTransaction(deps, tx);
    summary.checked++;
    if (result === 'confirmed') summary.confirmed++;
    if (result === 'expired') summary.expired++;
  }
  return summary;
}

// -------------------------------------------------------------------- callback
export interface CallbackDeps extends ReconcileDeps {
  callbackPathToken: string;
  findByInstruction(instructionId: string): Promise<{ id: string; callback_hash: string | null; created_at: string } | null>;
  securityEvent(kind: string, detail: Record<string, string>): Promise<void>;
}

const safeEqual = (a: string, b: string) => timingSafeEqual(Buffer.from(sha256Hex(a)), Buffer.from(sha256Hex(b)));
const headerValue = (headers: Record<string, string | string[] | undefined>, name: string) => {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};

let loggedShape = false;
/** The first callback logs header and body NAMES (never values) so we can confirm where Swish puts the identifier. */
function logShapeOnce(deps: CallbackDeps, headers: Record<string, unknown>, body: Record<string, unknown>) {
  if (loggedShape) return;
  loggedShape = true;
  deps.log(`Swish callback shape: headers=[${Object.keys(headers).sort().join(',')}] body=[${Object.keys(body).sort().join(',')}]`);
}

export type CallbackResult = { status: 200 | 400 | 401 | 404 | 500; outcome?: string };

/** POST /api/swish/callback/[pathToken]. The only thing that confirms money. */
export async function handleCallback(
  deps: CallbackDeps, pathToken: string, headers: Record<string, string | string[] | undefined>, body: unknown
): Promise<CallbackResult> {
  if (!safeEqual(pathToken, deps.callbackPathToken)) return { status: 404 };
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400 };
  const payload = body as Record<string, unknown>;
  const id = typeof payload.id === 'string' ? payload.id.toUpperCase() : '';
  if (!/^[0-9A-F]{32}$/.test(id)) return { status: 400 };
  logShapeOnce(deps, headers, payload);

  const tx = await deps.findByInstruction(id);
  if (!tx) { await deps.securityEvent('swish.callback_unknown', { instruction: id }); return { status: 404 }; }
  const identifier = headerValue(headers, 'callbackidentifier') ?? (typeof payload.callbackIdentifier === 'string' ? payload.callbackIdentifier : undefined);
  if (!identifier || !tx.callback_hash || !safeEqual(sha256Hex(identifier), tx.callback_hash)) {
    await deps.securityEvent('swish.callback_rejected', { transaction: tx.id, reason: identifier ? 'identifier_mismatch' : 'identifier_missing' });
    return { status: 401 };
  }

  try {
    // Never trust the body's status: ask Swish.
    const swish = await deps.getStatus(id);
    const outcome = await applyStatus(deps, id, swish, payload, tx.created_at);
    return { status: 200, outcome };
  } catch (e) {
    deps.log(`Swish callback processing failed: ${e instanceof SwishError ? e.kind : 'error'}`);
    return { status: 500 }; // Swish retries
  }
}
export const __resetCallbackLogForTests = () => { loggedShape = false; };
