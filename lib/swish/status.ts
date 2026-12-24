import type { SupabaseClient } from '@supabase/supabase-js';
import { getPaymentRequest, type PaymentStatus } from '@/lib/swish/client';
import { settlePayment, type Outcome, type SwishPaymentRow } from '@/lib/swish/confirm';

// Lost-callback safety net, run from the status route while a donor is watching: if a payment is still pending
// 15 s after it was created, ask Swish once (GET /v1/paymentrequests/{id}) and settle it through the SAME function
// the callback uses. At most one such check per payment every 10 s, claimed atomically in the database.
// last_checked_at is swish_payments.updated_at: it is only written when a payment is settled, and this claim.
export const LOST_CALLBACK_AFTER_MS = 15_000;
export const CHECK_EVERY_MS = 10_000;

export type StatusRow = SwishPaymentRow & { instruction_id: string; created_at: string };
export type PublicStatus = 'pending' | 'confirmed' | 'failed' | 'cancelled';

export type LostCallbackDeps = {
  now(): number;
  /** Atomically marks "checked now" if the last check was >= CHECK_EVERY_MS ago and the payment is still pending. */
  claim(row: StatusRow, checkedBeforeIso: string, nowIso: string): Promise<boolean>;
  getStatus(instructionId: string): Promise<PaymentStatus>;
  settle(row: StatusRow, real: PaymentStatus): Promise<Outcome>;
};

/** Returns the status to show. Swish being down or a database error never breaks the poll: it stays 'pending'. */
export async function statusWithLostCallbackCheck(row: StatusRow, deps: LostCallbackDeps): Promise<PublicStatus> {
  const current = row.status as PublicStatus;
  if (row.status !== 'pending') return current;
  const now = deps.now();
  if (now - Date.parse(row.created_at) < LOST_CALLBACK_AFTER_MS) return 'pending';
  try {
    if (!(await deps.claim(row, new Date(now - CHECK_EVERY_MS).toISOString(), new Date(now).toISOString()))) return 'pending';
    const outcome = await deps.settle(row, await deps.getStatus(row.instruction_id));
    return outcome === 'confirmed' || outcome === 'failed' || outcome === 'cancelled' ? outcome : 'pending';
  } catch { return 'pending'; }
}

export const lostCallbackDeps = (db: SupabaseClient): LostCallbackDeps => ({
  now: () => Date.now(),
  async claim(row, checkedBeforeIso, nowIso) {
    const { data, error } = await db.from('swish_payments').update({ updated_at: nowIso }).eq('id', row.id).eq('status', 'pending').lte('updated_at', checkedBeforeIso).select('id');
    return !error && (data?.length ?? 0) === 1;
  },
  getStatus: getPaymentRequest,
  settle: (row, real) => settlePayment(db, row, real)
});
