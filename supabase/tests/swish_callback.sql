-- Swish phases 3-4: confirm once, late PAID wins, amount must match, backoff claim is atomic.
BEGIN;
do $$
declare
  camp uuid; r jsonb; tx uuid; before_total bigint; res text; claim jsonb;
begin
  insert into campaigns (slug, title, goal_sek, fund_type, status, pledges_count_public)
  values ('al-rahma-main', 'Al-Rahmas huvudinsamling', 1, 'building', 'draft', false) on conflict (slug) do nothing;
  select id into camp from campaigns where slug = 'al-rahma-main';
  select confirmed_sek into before_total from homepage_totals;

  r := start_swish_donation(camp, 100, null, 'bh-cb-1', repeat('B', 32), 'cb-hash', 'CBREF001', null, null, false, false);
  tx := (r->>'id')::uuid;

  -- Not due yet (first check is 10 s after creation).
  if claim_swish_check(tx, array[10,20,40,80,160], 1) is not null then raise exception 'Claimed before it was due'; end if;
  update transactions set created_at = now() - interval '11 seconds' where id = tx;
  claim := claim_swish_check(tx, array[10,20,40,80,160], 1);
  if claim is null then raise exception 'Should be claimable after 10 s'; end if;
  if claim_swish_check(tx, array[10,20,40,80,160], 1) is not null then raise exception 'Second claim must wait for the backoff'; end if;
  if (select swish_check_attempts from transactions where id = tx) <> 1 then raise exception 'Attempt not counted'; end if;
  if (select swish_next_check_at - now() from transactions where id = tx) not between interval '15 seconds' and interval '21 seconds' then
    raise exception 'Next check should be ~20 s out';
  end if;

  -- Wrong amount never confirms.
  if confirm_swish_payment(repeat('B', 32), 'EXT-1', 'PAYREF1', 99, '{}'::jsonb) <> 'amount_mismatch' then raise exception 'Amount mismatch must not confirm'; end if;
  if (select status from transactions where id = tx) <> 'pending_provider' then raise exception 'Mismatch changed status'; end if;
  if confirm_swish_payment('NOPE', 'EXT-X', null, 100, '{}'::jsonb) <> 'unknown' then raise exception 'Unknown instruction'; end if;

  -- Late PAID after our side expired the request still wins; a replay is a no-op.
  update transactions set status = 'cancelled', failure_reason = 'expired' where id = tx;
  if (select confirmed_sek from homepage_totals) <> before_total then raise exception 'Cancelled request counted'; end if;
  res := confirm_swish_payment(repeat('B', 32), 'EXT-1', 'PAYREF1', 100, '{"status":"PAID"}'::jsonb);
  if res <> 'confirmed' then raise exception 'Late PAID should confirm, got %', res; end if;
  if confirm_swish_payment(repeat('B', 32), 'EXT-1', 'PAYREF1', 100, '{}'::jsonb) <> 'duplicate' then raise exception 'Replay must be a no-op'; end if;
  if (select confirmed_sek from homepage_totals) <> before_total + 100 then raise exception 'Total must rise by exactly 100, once'; end if;
  if (select count(*) from provider_payments where external_id = 'EXT-1') <> 1 then raise exception 'One provider_payments row'; end if;
  if (select paid_at is null or provider_payment_id <> 'PAYREF1' from transactions where id = tx) then raise exception 'paid_at/provider id missing'; end if;
  if claim_swish_check(tx, array[10,20,40,80,160], 1) is not null then raise exception 'Confirmed payments are never checked again'; end if;

  if has_function_privilege('anon', 'confirm_swish_payment(text,text,text,numeric,jsonb)', 'execute') then raise exception 'Public may confirm payments'; end if;
  if has_table_privilege('anon', 'provider_payments', 'select') then raise exception 'Public may read provider payments'; end if;
end; $$;
ROLLBACK;
