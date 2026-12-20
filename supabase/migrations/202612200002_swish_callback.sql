-- Swish Commerce, phases 3 and 4: confirm payments (callback), status checks with backoff.
-- Safe to run twice. Requires 202611300001/2 (statuses, swish columns) to be applied first.

alter table public.transactions add column if not exists paid_at timestamptz;
alter table public.transactions add column if not exists provider_payment_id text;
alter table public.transactions add column if not exists swish_check_attempts integer not null default 0;
alter table public.transactions add column if not exists swish_next_check_at timestamptz;
create index if not exists transactions_swish_due_idx on public.transactions (swish_next_check_at)
  where method = 'swish' and status in ('pending_provider', 'cancelled');

-- One row per provider payment. The unique key makes a replayed callback a no-op.
create table if not exists public.provider_payments (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  external_id text not null,
  our_reference uuid references public.transactions(id) on delete restrict,
  raw jsonb,
  received_at timestamptz not null default now(),
  unique (source, external_id)
);
alter table public.provider_payments enable row level security;
revoke all on public.provider_payments from public, anon, authenticated;

-- The only way a Swish payment becomes confirmed. Called with the status Swish itself reported
-- (GET over mTLS), never with the callback body's own status.
-- Returns: confirmed | duplicate | unknown | amount_mismatch | ignored
create or replace function public.confirm_swish_payment(
  p_instruction_id text, p_external_id text, p_payment_reference text, p_amount numeric, p_raw jsonb
) returns text
language plpgsql security invoker set search_path = public as $$
declare tx transactions%rowtype; inserted integer; updated integer;
begin
  select * into tx from transactions where swish_instruction_id = p_instruction_id and method = 'swish' for update;
  if not found then return 'unknown'; end if;
  if p_amount is not null and p_amount <> tx.amount_sek then
    update transactions set failure_reason = 'amount_mismatch' where id = tx.id and status <> 'confirmed';
    return 'amount_mismatch';
  end if;
  insert into provider_payments (source, external_id, our_reference, raw)
  values ('swish_commerce', p_external_id, tx.id, p_raw) on conflict (source, external_id) do nothing;
  get diagnostics inserted = row_count;
  if inserted = 0 then return 'duplicate'; end if;
  -- A late PAID wins, even after the request was cancelled or expired on our side.
  update transactions
     set status = 'confirmed', paid_at = now(), provider_payment_id = p_payment_reference,
         provider_ref = coalesce(provider_ref, p_payment_reference), failure_reason = null
   where id = tx.id and status in ('pending_provider', 'cancelled');
  get diagnostics updated = row_count;
  return case when updated = 1 then 'confirmed' else 'ignored' end;
end;
$$;

-- Atomically claims one status check: only when it is due, and pushes the next check out by the
-- backoff schedule (p_schedule seconds, p_jitter a factor such as 0.8-1.2). The first check is
-- 10 s after creation. Two pollers can never both claim the same slot.
create or replace function public.claim_swish_check(p_id uuid, p_schedule integer[], p_jitter numeric)
returns jsonb
language plpgsql security invoker set search_path = public as $$
declare r jsonb;
begin
  update transactions t
     set swish_check_attempts = t.swish_check_attempts + 1,
         swish_next_check_at = now() + make_interval(secs => p_schedule[least(t.swish_check_attempts + 2, array_length(p_schedule, 1))] * p_jitter)
   where t.id = p_id and t.method = 'swish' and t.swish_instruction_id is not null
     and (t.status = 'pending_provider'
          or (t.status = 'cancelled' and t.failure_reason = 'expired' and t.swish_check_attempts < 8 and t.created_at > now() - interval '1 day'))
     and coalesce(t.swish_next_check_at, t.created_at + interval '10 seconds') <= now()
  returning jsonb_build_object('id', t.id, 'instruction_id', t.swish_instruction_id, 'status', t.status, 'created_at', t.created_at) into r;
  return r;
end;
$$;

create or replace function public.swish_due_ids(p_limit integer) returns setof uuid
language sql stable security invoker set search_path = public as $$
  select t.id from transactions t
   where t.method = 'swish' and t.swish_instruction_id is not null
     and (t.status = 'pending_provider'
          or (t.status = 'cancelled' and t.failure_reason = 'expired' and t.swish_check_attempts < 8 and t.created_at > now() - interval '1 day'))
     and coalesce(t.swish_next_check_at, t.created_at + interval '10 seconds') <= now()
   order by coalesce(t.swish_next_check_at, t.created_at) limit least(greatest(p_limit, 1), 200);
$$;

revoke all on function public.confirm_swish_payment(text, text, text, numeric, jsonb) from public, anon, authenticated;
revoke all on function public.claim_swish_check(uuid, integer[], numeric) from public, anon, authenticated;
revoke all on function public.swish_due_ids(integer) from public, anon, authenticated;
grant execute on function public.confirm_swish_payment(text, text, text, numeric, jsonb) to service_role;
grant execute on function public.claim_swish_check(uuid, integer[], numeric) to service_role;
grant execute on function public.swish_due_ids(integer) to service_role;
