BEGIN;
do $$
declare
  d1 uuid; d2 uuid; d3 uuid; main uuid; c jsonb; hp0 bigint; n integer; tx uuid;
begin
  -- Baseline: whatever the earlier fixtures left behind. The deltas below are what matters.
  select raised_sek into hp0 from homepage_totals;
  insert into donations (display_name, amount_sek, method, status, is_anonymous) values ('Fatima Ali', 250, 'swish', 'pending', false) returning id into d1;
  insert into donations (display_name, amount_sek, method, status, is_anonymous) values ('Anonym givare', 100, 'swish', 'pending', true) returning id into d2;
  insert into swish_payments (donation_id, instruction_id, payee_reference, callback_id_hash, amount_sek) values (d1, repeat('A', 32), 'PAYREF1', 'h', 250), (d2, repeat('B', 32), 'PAYREF2', 'h', 100);

  -- Pending: no transaction, no change in either total.
  if exists (select 1 from transactions where legacy_id in (d1, d2)) then raise exception 'Pending payment already has a transaction'; end if;
  if (select raised_sek from homepage_totals) <> hp0 then raise exception 'Pending payment moved the total'; end if;

  -- Confirm: callback and cron both call it, repeatedly -> exactly one row, counted once.
  perform settle_swish_donation(d1, 'confirmed', 'SWISHREF1');
  perform settle_swish_donation(d1, 'confirmed', 'SWISHREF1');
  perform settle_swish_donation(d1, 'confirmed', null);
  select count(*) into n from transactions where legacy_id = d1;
  if n <> 1 then raise exception 'Expected one transaction, got %', n; end if;
  select id into main from campaigns where slug = 'al-rahma-main';
  if (select count(*) from transactions where legacy_id = d1 and source = 'swish_commerce' and method = 'swish' and status = 'confirmed' and campaign_id = main and provider_ref = 'SWISHREF1' and amount_sek = 250) <> 1 then raise exception 'Swish transaction columns wrong'; end if;
  if (select display_name from transactions where legacy_id = d1) <> 'Fatima' then raise exception 'First name only, with consent'; end if;
  if (select raised_sek from homepage_totals) <> hp0 + 250 then raise exception 'Homepage total must rise by the amount exactly once'; end if;
  if (select status from donations where id = d1) <> 'confirmed' then raise exception 'Donation not confirmed'; end if;

  -- Anonymous donor: no name; falls back to our own payee reference when Swish gave none.
  perform settle_swish_donation(d2, 'confirmed', null);
  if (select display_name from transactions where legacy_id = d2) is not null then raise exception 'Anonymous gift shows a name'; end if;
  if (select provider_ref from transactions where legacy_id = d2) <> 'PAYREF2' then raise exception 'Payee reference fallback missing'; end if;
  if (select raised_sek from homepage_totals) <> hp0 + 350 then raise exception 'Second payment total wrong'; end if;

  -- check_totals is zero everywhere (the opening balance and unrelated fixtures are already reconciled).
  c := check_totals();
  if (c->>'legacy_counter_diff')::int <> 0 or (c->>'linked_diff')::int <> 0 or (c->>'homepage_diff')::int <> 0 then raise exception 'check_totals not zero: %', c; end if;

  -- Staff refund the payment in Transaktioner: the same row changes, the donation follows, totals drop once.
  select id into tx from transactions where legacy_id = d1;
  update transactions set status = 'refunded', refund_reason = 'Test' where id = tx;
  if (select status from donations where id = d1) <> 'rejected' then raise exception 'Donation did not follow the refund'; end if;
  if (select raised_sek from homepage_totals) <> hp0 + 100 then raise exception 'Refund did not lower the total'; end if;
  c := check_totals();
  if (c->>'legacy_counter_diff')::int <> 0 or (c->>'linked_diff')::int <> 0 or (c->>'homepage_diff')::int <> 0 then raise exception 'check_totals not zero after refund: %', c; end if;
  -- A repeated PAID never brings a refunded payment back.
  perform settle_swish_donation(d1, 'confirmed', null);
  if (select status from transactions where id = tx) <> 'refunded' or (select count(*) from transactions where legacy_id = d1) <> 1 then raise exception 'Refunded payment was revived'; end if;

  -- Rejected: our expiry closes a pending payment; no transaction is created for money that never moved.
  insert into donations (display_name, amount_sek, method, status, is_anonymous) values ('Anonym givare', 75, 'swish', 'pending', true) returning id into d3;
  perform settle_swish_donation(d3, 'rejected');
  if (select status from donations where id = d3) <> 'rejected' or exists (select 1 from transactions where legacy_id = d3) then raise exception 'Rejected payment wrong'; end if;
  -- ...and a late PAID still wins: the same donation is confirmed and gets its single transaction.
  perform settle_swish_donation(d3, 'confirmed', 'LATE1');
  perform settle_swish_donation(d3, 'confirmed', 'LATE1');
  if (select status from donations where id = d3) <> 'confirmed' or (select count(*) from transactions where legacy_id = d3 and status = 'confirmed') <> 1 then raise exception 'Late PAID did not win'; end if;
  if (select raised_sek from homepage_totals) <> hp0 + 175 then raise exception 'Late PAID total wrong'; end if;
  -- Rejecting after it was confirmed changes nothing.
  perform settle_swish_donation(d3, 'rejected');
  if (select status from donations where id = d3) <> 'confirmed' then raise exception 'Confirmed donation was rejected'; end if;

  c := check_totals();
  if (c->>'legacy_counter_diff')::int <> 0 or (c->>'linked_diff')::int <> 0 or (c->>'homepage_diff')::int <> 0 or (c->>'unlinked_confirmed_donations')::int <> 0 then raise exception 'check_totals not zero at the end: %', c; end if;
end $$;
ROLLBACK;
