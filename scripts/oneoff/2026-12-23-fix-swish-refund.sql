-- ONE-OFF correction. Run once per database (it is also safe to run twice: the second run changes nothing).
-- Run AFTER taking a backup, inside your own transaction:   begin;  \i this-file  ...check output...  commit;
--
-- Background: transaction ea7708f3-… (10 kr, Swish ref 9CA525F0F83146A680C2C79276553878) was marked "Återbetald"
-- ("tester") in the admin, but that button only changed a status in our system. No refund was ever sent to Swish and
-- the money is still in the account. This sets the transaction back to confirmed (the donation follows through the
-- existing trigger) and writes an audit_log entry. The actor is the admin who pressed the refund button (taken from
-- the audit_log, and required to be an owner in `admins`); nothing about the person is hard-coded.
--
-- Not a migration on purpose: it must not run on new databases. If this database does not have the row, it stops with an error.

-- BEFORE
select 'BEFORE' as step, (select raised_sek from public.homepage_totals) as raised_sek,
       (select status from public.transactions where id = 'ea7708f3-da29-4f04-91f4-df0224c5793e') as tx_status,
       (select status from public.donations where id = '60557650-e0ab-4ab4-81fd-4842f842c576') as donation_status,
       public.check_totals() - 'info' as check_totals;

do $$
declare
  tx uuid := 'ea7708f3-da29-4f04-91f4-df0224c5793e';
  don uuid := '60557650-e0ab-4ab4-81fd-4842f842c576';
  ref text := '9CA525F0F83146A680C2C79276553878';
  note text := 'Återbetalning via Swish genomfördes inte. Pengarna finns kvar. Återbetalas manuellt via banken.';
  t public.transactions%rowtype; actor uuid; nm text; before_sek bigint; after_sek bigint; c jsonb; old_reason text;
begin
  select * into t from public.transactions where id = tx and legacy_id = don and provider_ref = ref and amount_sek = 10 and source = 'swish_commerce';
  if not found then raise exception 'Transaktionen % finns inte i den här databasen (eller stämmer inte). Avbryter.', tx; end if;
  if t.status = 'confirmed' then raise notice 'Redan rättad (status confirmed). Inget ändrat.'; return; end if;
  if t.status <> 'refunded' then raise exception 'Oväntad status %. Avbryter.', t.status; end if;

  select user_id into actor from public.audit_log where action = 'transaction.refund' and object_id = tx::text order by id desc limit 1;
  select coalesce(nullif(trim(full_name), ''), 'Admin') into nm from public.admins where user_id = actor and role = 'owner';
  if actor is null or nm is null then raise exception 'Hittar ingen owner som gjorde återbetalningen i audit_log/admins. Avbryter.'; end if;

  select raised_sek into before_sek from public.homepage_totals;
  old_reason := t.refund_reason;
  update public.transactions set status = 'confirmed', refund_reason = null where id = tx and status = 'refunded';
  insert into public.audit_log (user_id, user_name, action, object_type, object_id, object_label, changes)
  values (actor, nm, 'transaction.correction', 'transaction', tx::text, '10 kr', jsonb_build_object(
    'status', jsonb_build_object('from', 'refunded', 'to', 'confirmed'),
    'refund_reason', jsonb_build_object('from', old_reason, 'to', null),
    'comment', jsonb_build_object('from', null, 'to', note)));

  -- AFTER checks: abort (and roll back your transaction) if anything is off.
  select raised_sek into after_sek from public.homepage_totals;
  if after_sek <> before_sek + 10 then raise exception 'raised_sek blev % (väntat %)', after_sek, before_sek + 10; end if;
  if (select status from public.donations where id = don) <> 'confirmed' then raise exception 'Donationen följde inte med'; end if;
  c := public.check_totals();
  if (c->>'legacy_counter_diff')::int <> 0 or (c->>'linked_diff')::int <> 0 or (c->>'homepage_diff')::int <> 0 or (c->>'unlinked_confirmed_donations')::int <> 0 then
    raise exception 'check_totals är inte noll: %', c - 'info';
  end if;
  raise notice 'Rättad. raised_sek % -> %. Utfört som % (audit_log).', before_sek, after_sek, nm;
end $$;

-- AFTER
select 'AFTER' as step, (select raised_sek from public.homepage_totals) as raised_sek,
       (select status from public.transactions where id = 'ea7708f3-da29-4f04-91f4-df0224c5793e') as tx_status,
       (select count(*) from public.transactions where legacy_id = '60557650-e0ab-4ab4-81fd-4842f842c576') as tx_rows_for_donation,
       (select status from public.donations where id = '60557650-e0ab-4ab4-81fd-4842f842c576') as donation_status,
       public.check_totals() - 'info' as check_totals;
