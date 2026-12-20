import 'server-only';
import { supabaseAdmin } from '@/lib/supabase/server';
import { getSwishClient } from './client';
import { BACKOFF_SECONDS, type CallbackDeps, type ClaimDeps, type TxRef } from './reconcile';

// Wires the pure reconcile logic to Swish (mTLS) and Supabase (service role). Node runtime only.

export function createSwishStore(): CallbackDeps & ClaimDeps {
  const db = supabaseAdmin();
  const client = getSwishClient();
  return {
    callbackPathToken: client.config.callbackPathToken,
    getStatus: id => client.getPaymentRequest(id),
    confirm: async ({ instructionId, externalId, paymentReference, amountKr, raw }) => {
      const { data, error } = await db.rpc('confirm_swish_payment', {
        p_instruction_id: instructionId, p_external_id: externalId, p_payment_reference: paymentReference, p_amount: amountKr, p_raw: raw
      });
      if (error) throw new Error('confirm failed');
      return String(data);
    },
    finish: async (instructionId, state, reason) => {
      await db.from('transactions').update({ status: state, failure_reason: reason })
        .eq('swish_instruction_id', instructionId).eq('method', 'swish').eq('status', 'pending_provider');
    },
    findByInstruction: async instructionId => {
      const { data } = await db.from('transactions').select('id, swish_callback_hash, created_at')
        .eq('swish_instruction_id', instructionId).eq('method', 'swish').maybeSingle();
      return data ? { id: data.id as string, callback_hash: data.swish_callback_hash as string | null, created_at: data.created_at as string } : null;
    },
    securityEvent: async (kind, detail) => {
      console.warn(`Security event ${kind}`, detail);
      await db.from('audit_log').insert({ action: kind, object_type: 'swish_callback', object_id: detail.transaction ?? detail.instruction ?? null, user_name: 'Swish callback', changes: detail });
    },
    claim: async (transactionId, jitter) => {
      const { data } = await db.rpc('claim_swish_check', { p_id: transactionId, p_schedule: [...BACKOFF_SECONDS], p_jitter: jitter });
      return (data as TxRef | null) ?? null;
    },
    dueIds: async limit => {
      const { data } = await db.rpc('swish_due_ids', { p_limit: limit });
      return (data as string[] | null) ?? [];
    },
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    now: () => new Date(),
    log: m => console.warn(m)
  };
}
