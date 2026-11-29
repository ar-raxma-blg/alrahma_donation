BEGIN;
do $$
declare
  c jsonb; r jsonb; r2 jsonb; main uuid; sys constant uuid := '00000000-0000-4000-8000-000000000001';
  before_tx integer; owner_id constant uuid := '22222222-2222-4222-8222-222222222222';
  ct campaign_totals; settings campaign_settings; reg jsonb; txid uuid; hp0 bigint; confirmed0 bigint;
  payment constant jsonb := '{"swish_number":"","paypal_link":"","card_link":"","bankgiro":"","plusgiro":"","iban":"","bic":"","account_holder":"","bank_name":"","account_number":""}';
begin
  update campaign_totals set opening_raised_sek = 10000 where id = 'main';

  -- Legacy confirmed gifts that never had a transaction, plus one pending gift.
  insert into donations (display_name, amount_sek, method, status, is_anonymous, confirmed_at, paid_on)
  values ('Ali Hassan', 1000, 'cash', 'confirmed', false, now(), current_date),
         ('Anonymous', 500, 'swish', 'confirmed', true, now(), null),
         ('Pending Person', 300, 'swish', 'pending', false, null, null);

  -- A public registration confirmed in the dashboard: already mirrored, must never be copied again.
  reg := register_donation(jsonb_build_object('fullName','Totals Donor','email','totals@example.invalid','phone','+46700000009','preferredLanguage','en',
    'gdprConsent',true,'publicDisplayConsent',true,'displayName','Totals','paymentMethod','swish','frequency','onetime','amountSek',1200,
    'comms',jsonb_build_object('email',false,'sms',false,'whatsapp',false,'none',true),
    'processingConsentText','p','displayConsentText','d','notificationConsentText','n'));
  select id into txid from transactions where provider_ref = reg->>'reference';
  if (select legacy_id from transactions where id = txid) is distinct from (select id from donations where reference = reg->>'reference') then raise exception 'Mirrored gift not linked at creation'; end if;
  if (select source from transactions where id = txid) <> 'public_form' then raise exception 'Public form source wrong'; end if;
  update transactions set status = 'confirmed', approved_by = null where id = txid;

  -- Before the backfill the new total is behind the legacy one by the unmirrored gifts.
  c := check_totals();
  if (c->>'linked_diff')::int <> 1500 or (c->>'unlinked_confirmed_donations')::int <> 2 then raise exception 'Pre-backfill check wrong: %', c; end if;

  r := backfill_legacy_donations();
  if (r->>'inserted')::int <> 2 or (r->>'inserted_sek')::int <> 1500 or (r->>'status_mismatches')::int <> 0 then raise exception 'Backfill result wrong: %', r; end if;
  select id into main from campaigns where slug = 'al-rahma-main';

  -- Backfilled rows are distinguishable, attributed to the system record, and carry no personal data.
  if (select count(*) from transactions where source = 'legacy_backfill' and status = 'confirmed' and approved_by = sys and donor_id is null and campaign_id = main) <> 2 then raise exception 'Backfilled rows wrong'; end if;
  if (select display_name from transactions where source = 'legacy_backfill' and amount_sek = 1000) <> 'Ali' then raise exception 'First name only expected'; end if;
  if (select display_name from transactions where source = 'legacy_backfill' and amount_sek = 500) is not null then raise exception 'Anonymous gift shows a name'; end if;
  if (select name from system_actors where id = sys) <> 'System – migrering' then raise exception 'System actor missing'; end if;
  begin
    update system_actors set can_login = true where id = sys;
    raise exception 'System actor could be given login';
  exception when check_violation then null;
  end;
  if (select count(*) from audit_log where action = 'totals.backfill') <> 1 then raise exception 'Backfill must write exactly one audit entry'; end if;
  if (select (changes->'inserted'->>'to')::int from audit_log where action = 'totals.backfill') <> 2 then raise exception 'Audit counts wrong'; end if;

  -- Idempotent: a second run adds nothing, links nothing and writes no new audit entry.
  select count(*) into before_tx from transactions;
  r2 := backfill_legacy_donations();
  if (r2->>'inserted')::int <> 0 or (r2->>'linked')::int <> 0 or (select count(*) from transactions) <> before_tx
     or (select count(*) from audit_log where action = 'totals.backfill') <> 1 then raise exception 'Backfill not idempotent: %', r2; end if;

  -- Reconciliation is zero and the old and new homepage totals agree.
  c := check_totals();
  if (c->>'legacy_counter_diff')::int <> 0 or (c->>'linked_diff')::int <> 0 or (c->>'unlinked_confirmed_donations')::int <> 0 or (c->>'homepage_diff')::int <> 0 then raise exception 'check_totals not zero: %', c; end if;
  if (c->'info'->>'old_homepage_total_sek')::int <> 10000 + 2700 or (c->'info'->>'new_homepage_total_sek')::int <> 10000 + 2700 then raise exception 'Homepage totals differ: %', c; end if;
  if (select raised_sek from homepage_totals) <> 12700 then raise exception 'homepage_totals wrong'; end if;

  -- Manual gifts in the main collection now count (new expectation); the legacy counter does not move.
  insert into transactions (campaign_id, amount_sek, method, status, registered_by, approved_by)
  values (main, 400, 'cash', 'confirmed', gen_random_uuid(), gen_random_uuid());
  c := check_totals();
  if (select raised_sek from homepage_totals) <> 13100 or (c->>'homepage_diff')::int <> 0 or (c->'info'->>'manual_transactions_sek')::int <> 400
     or (select raised_sek from campaign_totals where id = 'main') <> 2700 then raise exception 'Manual gift not counted once: %', c; end if;

  -- Editing a legacy gift is picked up by the reconciliation (so it cannot drift silently).
  update donations set status = 'rejected' where display_name = 'Ali Hassan';
  if (check_totals()->>'linked_diff')::int <> -1000 then raise exception 'Drift not detected'; end if;
  update donations set status = 'confirmed' where display_name = 'Ali Hassan';

  -- Opening balance: every change is audited; the settings function sets it against confirmed transactions.
  if (select count(*) from audit_log where action = 'opening_balance.change') <> 1 then raise exception 'Direct opening-balance change not audited'; end if;
  insert into auth.users (id) values (owner_id);
  insert into admins (user_id, role) values (owner_id, 'owner');
  select * into ct from campaign_totals where id = 'main';
  select * into settings from campaign_settings where id = 'main';
  select confirmed_sek into confirmed0 from homepage_totals;
  perform save_homepage_settings(payment, 50000, confirmed0 + 7777, settings.updated_at, ct.updated_at, owner_id, 'Owner Test');
  if (select raised_sek from homepage_totals) <> confirmed0 + 7777 or (select opening_raised_sek from campaign_totals where id = 'main') <> 7777 then raise exception 'Opening balance not set against confirmed total'; end if;
  if not exists (select 1 from audit_log where action = 'opening_balance.change' and user_id = owner_id and user_name = 'Owner Test'
                 and (changes->'opening_raised_sek'->>'from')::int = 10000 and (changes->'opening_raised_sek'->>'to')::int = 7777) then raise exception 'Opening balance audit missing actor'; end if;
  begin
    perform save_homepage_settings(payment, 50000, confirmed0 - 1, (select updated_at from campaign_settings where id = 'main'), (select updated_at from campaign_totals where id = 'main'), owner_id, 'Owner Test');
    raise exception 'Total below confirmed gifts accepted';
  exception when sqlstate '22023' then null;
  end;

  -- The reconciliation functions are not reachable by public roles.
  if has_function_privilege('anon', 'check_totals()', 'execute') or has_function_privilege('authenticated', 'backfill_legacy_donations()', 'execute') then raise exception 'Reconciliation exposed'; end if;
  if not has_table_privilege('anon', 'homepage_totals', 'select') or has_table_privilege('anon', 'system_actors', 'select') then raise exception 'View grants wrong'; end if;
end; $$;
ROLLBACK;
