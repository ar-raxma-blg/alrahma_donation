import type { SupabaseClient } from '@supabase/supabase-js';
import type { PaymentStatus } from '@/lib/swish/client';
import { mapStatus } from '@/lib/swish/utils';

export type SwishPaymentRow = { id: string; donation_id: string; status: string; amount_sek: number; error_code?: string | null };
export type Outcome = 'confirmed' | 'failed' | 'cancelled' | 'pending' | 'error';

// A payment we closed ourselves because Swish still said pending after 15 min (see reconcile.ts).
// A late PAID must still win: the money moved, so it is revived instead of staying rejected.
export const isExpiredByUs = (p: Pick<SwishPaymentRow, 'status' | 'error_code'>) => p.status === 'cancelled' && p.error_code === 'EXPIRED';

// Applies Swish's REAL status (from GET /v1/paymentrequests, never a callback body) to our rows.
// Shared by the callback and the status/reconcile path. Every write is conditional on 'pending',
// so repeats are harmless and the totals trigger (pending -> confirmed) fires at most once.
export async function settlePayment(db: SupabaseClient, payment: SwishPaymentRow, real: PaymentStatus): Promise<Outcome> {
  const outcome = mapStatus(real.status);
  const now = new Date().toISOString();
  if (outcome === 'pending') return 'pending';

  if (outcome === 'confirmed') {
    if (Number(real.amount) !== payment.amount_sek) {
      console.error('[swish] amount mismatch for payment', payment.id);
      return 'error'; // never count; needs manual review
    }
    // Donation first, payment second: a retry after a partial failure completes the job.
    // Only our own expiry is revived; a status Swish itself reported (declined, cancelled) is final.
    const revive = isExpiredByUs(payment);
    const d = await db.from('donations').update({ status: 'confirmed', confirmed_at: now }).eq('id', payment.donation_id).in('status', revive ? ['pending', 'rejected'] : ['pending']);
    if (d.error) return 'error';
    const p = await db.from('swish_payments').update({ status: 'confirmed', error_code: null, swish_payment_reference: real.paymentReference ?? null, updated_at: now }).eq('id', payment.id).in('status', revive ? ['pending', 'cancelled'] : ['pending']);
    return p.error ? 'error' : 'confirmed';
  }

  const p = await db.from('swish_payments').update({ status: outcome, error_code: real.errorCode ?? null, updated_at: now }).eq('id', payment.id).eq('status', 'pending');
  if (p.error) return 'error';
  const d = await db.from('donations').update({ status: 'rejected' }).eq('id', payment.donation_id).eq('status', 'pending');
  return d.error ? 'error' : outcome;
}
