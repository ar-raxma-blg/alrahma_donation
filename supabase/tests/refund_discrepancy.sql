BEGIN;
do $$
declare
  owner uuid := '21111111-1111-4111-8111-111111111111'; kassor uuid := '22222222-2222-4222-8222-222222222222'; kassor2 uuid := '23333333-3333-4333-8333-333333333333';
  d1 uuid; d2 uuid; tx1 uuid; tx2 uuid; hp0 bigint; c jsonb; audits0 integer; msg text;
begin
  insert into auth.users(id) values (owner), (kassor), (kassor2);
  insert into admins(user_id, full_name, role) values (owner, 'Olle Owner', 'owner'), (kassor, 'Karin Kassör', 'admin'), (kassor2, 'Kalle Kassör', 'admin');
  select raised_sek into hp0 from homepage_totals;
  insert into donations (display_name, amount_sek, method, status, is_anonymous) values ('Anna', 200, 'swish', 'pending', false) returning id into d1;
  insert into donations (display_name, amount_sek, method, status, is_anonymous) values ('Anonym givare', 10, 'swish', 'pending', true) returning id into d2;
  insert into swish_payments (donation_id, instruction_id, payee_reference, callback_id_hash, amount_sek) values (d1, repeat('C', 32), 'RD1', 'h', 200), (d2, repeat('D', 32), 'RD2', 'h', 10);
  perform settle_swish_donation(d1, 'confirmed', 'RD-REF1'); perform settle_swish_donation(d2, 'confirmed', 'RD-REF2');
  select id into tx1 from transactions where legacy_id = d1; select id into tx2 from transactions where legacy_id = d2;
  if (select raised_sek from homepage_totals) <> hp0 + 210 then raise exception 'setup total wrong'; end if;

  -- ---- Manual refund: owner only, comment required, whole amount only
  begin perform register_manual_refund(tx1, kassor, current_date, 200, 'Återbetalt via bank'); raise exception 'non-owner refunded';
  exception when insufficient_privilege then null; end;
  begin perform register_manual_refund(tx1, owner, current_date, 200, '  '); raise exception 'refund without comment';
  exception when invalid_parameter_value then null; end;
  begin perform register_manual_refund(tx1, owner, current_date, 150, 'Delåterbetalning'); raise exception 'partial refund accepted';
  exception when invalid_parameter_value then get stacked diagnostics msg = message_text; if msg <> 'Endast hel återbetalning stöds just nu.' then raise exception 'wrong message: %', msg; end if; end;
  begin perform register_manual_refund(tx1, owner, current_date + 3, 200, 'Framtid'); raise exception 'future date accepted';
  exception when invalid_parameter_value then null; end;
  if (select status from transactions where id = tx1) <> 'confirmed' then raise exception 'rejected refunds changed the row'; end if;

  select count(*) into audits0 from audit_log where action = 'transaction.manual_refund';
  perform register_manual_refund(tx1, owner, current_date, 200, 'Återbetalt via Swedbank, ref 123');
  if (select raised_sek from homepage_totals) <> hp0 + 10 then raise exception 'refund must take the whole transaction out of the total'; end if;
  if (select count(*) from audit_log where action = 'transaction.manual_refund' and user_id = owner and object_id = tx1::text) <> audits0 + 1 then raise exception 'refund not audited'; end if;
  if not exists (select 1 from transactions where id = tx1 and status = 'refunded' and refunded_by = owner and refunded_by_name = 'Olle Owner' and refunded_at is not null and refund_amount_sek = 200 and refund_reason like '%Swedbank%') then raise exception 'refund not signed'; end if;
  if (select status from donations where id = d1) <> 'rejected' then raise exception 'donation did not follow the refund'; end if;
  begin perform register_manual_refund(tx1, owner, current_date, 200, 'Igen'); raise exception 'refunded twice';
  exception when invalid_parameter_value then null; end;
  c := check_totals();
  if (c->>'legacy_counter_diff')::int <> 0 or (c->>'linked_diff')::int <> 0 or (c->>'homepage_diff')::int <> 0 then raise exception 'check_totals after refund: %', c; end if;

  -- ---- Discrepancy: excluded from the total, four eyes, counts again afterwards
  begin perform mark_transaction_discrepancy(tx2, kassor, ''); raise exception 'mark without comment';
  exception when invalid_parameter_value then null; end;
  begin perform mark_transaction_discrepancy(tx2, '99999999-9999-4999-8999-999999999999', 'Okänd'); raise exception 'non-admin marked';
  exception when insufficient_privilege then null; end;
  perform mark_transaction_discrepancy(tx2, kassor, 'Finns inte på kontoutdraget');
  if (select raised_sek from homepage_totals) <> hp0 then raise exception 'open discrepancy must not count (hp0=%, now=%)', hp0, (select raised_sek from homepage_totals); end if;
  if (select confirmed_sek from campaign_stats where campaign_id = (select id from campaigns where slug = 'al-rahma-main')) is null then raise exception 'campaign_stats missing'; end if;
  c := check_totals();
  if (c->>'legacy_counter_diff')::int <> 0 or (c->>'linked_diff')::int <> 0 or (c->>'homepage_diff')::int <> 0 then raise exception 'check_totals with open discrepancy: %', c; end if;
  if (c->'info'->>'open_discrepancies')::int <> 1 then raise exception 'open discrepancy count wrong: %', c; end if;
  begin perform mark_transaction_discrepancy(tx2, kassor2, 'Dubbel'); raise exception 'marked twice';
  exception when invalid_parameter_value then null; end;
  begin perform register_manual_refund(tx2, owner, current_date, 10, 'Under avvikelse'); raise exception 'refund while discrepant';
  exception when invalid_parameter_value then null; end;
  -- The marker cannot resolve it, not even by writing the row directly (trigger).
  begin perform resolve_transaction_discrepancy(tx2, kassor, 'Själv'); raise exception 'marker resolved own discrepancy';
  exception when insufficient_privilege then null; end;
  begin update transactions set discrepancy = false, discrepancy_note = null, discrepancy_by = null, discrepancy_by_name = null, discrepancy_at = null where id = tx2; raise exception 'direct update cleared the flag';
  exception when insufficient_privilege then null; end;
  begin perform resolve_transaction_discrepancy(tx2, kassor2, ''); raise exception 'resolved without comment';
  exception when invalid_parameter_value then null; end;
  -- The legacy donation follows (counter, public feed, plan progress), and a repeated PAID cannot revive it.
  if (select status from donations where id = d2) <> 'rejected' then raise exception 'legacy donation must not count while discrepant'; end if;
  perform settle_swish_donation(d2, 'confirmed', null);
  if (select status from donations where id = d2) <> 'rejected' or (select raised_sek from homepage_totals) <> hp0 then raise exception 'repeated PAID revived a discrepant payment'; end if;
  c := check_totals();
  if (c->>'legacy_counter_diff')::int <> 0 or (c->>'linked_diff')::int <> 0 or (c->>'homepage_diff')::int <> 0 then raise exception 'check_totals after repeated PAID: %', c; end if;
  perform resolve_transaction_discrepancy(tx2, kassor2, 'Hittad på kontot');
  if (select status from donations where id = d2) <> 'confirmed' then raise exception 'legacy donation not restored on resolve'; end if;
  if (select raised_sek from homepage_totals) <> hp0 + 10 then raise exception 'resolved discrepancy must count again'; end if;
  if exists (select 1 from transactions where id = tx2 and (discrepancy or discrepancy_by is not null)) then raise exception 'flag not removed'; end if;
  if (select count(*) from audit_log where object_id = tx2::text and action in ('transaction.discrepancy_mark', 'transaction.discrepancy_resolve')) <> 2 then raise exception 'history incomplete'; end if;
  if (select user_id from audit_log where object_id = tx2::text and action = 'transaction.discrepancy_resolve') <> kassor2 then raise exception 'resolver not signed'; end if;
  c := check_totals();
  if (c->>'legacy_counter_diff')::int <> 0 or (c->>'linked_diff')::int <> 0 or (c->>'homepage_diff')::int <> 0 or (c->'info'->>'open_discrepancies')::int <> 0 then raise exception 'check_totals after resolve: %', c; end if;

  -- ---- Pledge instalment: an open discrepancy makes it outstanding again, resolving makes it paid
  declare
    reg jsonb; plan_ref text; pl pledges; inst uuid; ptx uuid; plan_row payment_plans; bal record;
  begin
    reg := register_donation(jsonb_build_object('fullName','Plan Donor','email','plan-dc@example.invalid','phone','+46700000009','preferredLanguage','en',
      'gdprConsent',true,'publicDisplayConsent',false,'displayName','','paymentMethod','bank_transfer','frequency','monthly','amountSek',6000,'months',6,
      'comms',jsonb_build_object('email',true,'sms',false,'whatsapp',false,'none',false),'processingConsentText','p','displayConsentText','d','notificationConsentText','n'));
    plan_ref := reg->>'reference';
    select * into pl from pledges where reference = plan_ref;
    select id into inst from pledge_installments where pledge_id = pl.id and seq = 1;
    update payment_plans set first_due_on = current_date - 60 where reference = plan_ref;
    insert into transactions (campaign_id, amount_sek, method, status, donor_id, installment_id, registered_by)
    values (pl.campaign_id, 1000, 'bank_transfer', 'awaiting_approval', pl.donor_id, inst, null) returning id into ptx;
    update transactions set status = 'confirmed', approved_by = gen_random_uuid() where id = ptx;
    select * into bal from installment_balances where installment_id = inst;
    if bal.paid_sek <> 1000 or bal.outstanding_sek <> 0 then raise exception 'instalment should be paid: %', bal; end if;
    select * into plan_row from payment_plans where reference = plan_ref;
    if plan_row.installments_paid <> 1 then raise exception 'plan progress should be 1'; end if;
    if plan_reminder_details(plan_row.id, 1) is not null then raise exception 'no reminder for a paid instalment'; end if;

    perform mark_transaction_discrepancy(ptx, kassor, 'Pengarna kom aldrig in');
    select * into bal from installment_balances where installment_id = inst;
    if bal.paid_sek <> 0 or bal.outstanding_sek <> 1000 then raise exception 'discrepant instalment must be outstanding again: %', bal; end if;
    if (select installments_paid from payment_plans where reference = plan_ref) <> 0 then raise exception 'plan progress must drop back to 0'; end if;
    if not (plan_reminder_details(plan_row.id, 1) ? 'amount') then raise exception 'reminders must keep going while the discrepancy is open'; end if;
    c := check_totals();
    if (c->>'legacy_counter_diff')::int <> 0 or (c->>'linked_diff')::int <> 0 or (c->>'homepage_diff')::int <> 0 then raise exception 'check_totals with discrepant instalment: %', c; end if;

    perform resolve_transaction_discrepancy(ptx, kassor2, 'Hittad på kontot');
    select * into bal from installment_balances where installment_id = inst;
    if bal.paid_sek <> 1000 or bal.outstanding_sek <> 0 then raise exception 'resolved instalment must be paid: %', bal; end if;
    if (select installments_paid from payment_plans where reference = plan_ref) <> 1 then raise exception 'plan progress must be 1 again'; end if;
    if plan_reminder_details(plan_row.id, 1) is not null then raise exception 'reminder must stop once resolved'; end if;
    c := check_totals();
    if (c->>'legacy_counter_diff')::int <> 0 or (c->>'linked_diff')::int <> 0 or (c->>'homepage_diff')::int <> 0 then raise exception 'check_totals after resolving instalment: %', c; end if;
  end;
end $$;
ROLLBACK;
