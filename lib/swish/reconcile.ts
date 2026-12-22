import type { SupabaseClient } from '@supabase/supabase-js';
import { getPaymentRequest, type PaymentStatus } from '@/lib/swish/client';
import { settlePayment, type Outcome, type SwishPaymentRow } from '@/lib/swish/confirm';

// Safety net for payments whose callback never arrived and whose donor closed the status page.
// It only READS status from Swish (GET); it never creates a payment request.

/** Leave brand-new payments to the callback and the status page. */
export const MIN_AGE_MS = 60_000;
/** Swish no longer reports a request as pending after this long: close it on our side. */
export const EXPIRE_AFTER_MS = 15 * 60_000;
export const BATCH = 50;
export const SPACING_MS = 1_000;

type Row = SwishPaymentRow & { instruction_id: string; created_at: string };
export type ReconcileDeps = {
  list(olderThanIso: string, limit: number): Promise<Row[]>;
  getStatus(instructionId: string): Promise<PaymentStatus>;
  settle(row: Row, real: PaymentStatus): Promise<Outcome>;
  /** pending -> cancelled / donation rejected, only if still pending. */
  expire(row: Row): Promise<void>;
  now(): number;
  sleep(ms: number): Promise<void>;
};

export type ReconcileResult = { checked: number; confirmed: number; closed: number; expired: number; errors: number };

export async function reconcile(deps: ReconcileDeps): Promise<ReconcileResult> {
  const result: ReconcileResult = { checked: 0, confirmed: 0, closed: 0, expired: 0, errors: 0 };
  const rows = await deps.list(new Date(deps.now() - MIN_AGE_MS).toISOString(), BATCH);
  for (const [i, row] of rows.entries()) {
    if (i > 0) await deps.sleep(SPACING_MS);
    result.checked++;
    try {
      const outcome = await deps.settle(row, await deps.getStatus(row.instruction_id));
      if (outcome === 'confirmed') result.confirmed++;
      else if (outcome === 'failed' || outcome === 'cancelled') result.closed++;
      else if (outcome === 'error') result.errors++;
      else if (deps.now() - Date.parse(row.created_at) > EXPIRE_AFTER_MS) { await deps.expire(row); result.expired++; }
    } catch { result.errors++; } // Swish unreachable: try again next run
  }
  return result;
}

export function reconcileDeps(db: SupabaseClient): ReconcileDeps {
  return {
    async list(olderThanIso, limit) {
      const { data, error } = await db.from('swish_payments')
        .select('id, donation_id, status, amount_sek, instruction_id, created_at')
        .eq('status', 'pending').lt('created_at', olderThanIso).order('created_at').limit(limit);
      if (error) throw new Error('Cannot list pending Swish payments');
      return (data ?? []) as Row[];
    },
    getStatus: getPaymentRequest,
    settle: (row, real) => settlePayment(db, row, real),
    async expire(row) {
      const now = new Date().toISOString();
      await db.from('swish_payments').update({ status: 'cancelled', error_code: 'EXPIRED', updated_at: now }).eq('id', row.id).eq('status', 'pending');
      await db.from('donations').update({ status: 'rejected' }).eq('id', row.donation_id).eq('status', 'pending');
    },
    now: () => Date.now(),
    sleep: ms => new Promise(r => setTimeout(r, ms))
  };
}
