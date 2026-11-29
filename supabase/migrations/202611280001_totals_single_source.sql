-- Phase 0 (Swish plan): one source of truth for money.
--
-- Public totals are read from confirmed `transactions` (via campaign_stats).
-- Legacy `donations` are linked to their transaction through transactions.legacy_id;
-- confirmed legacy gifts that never had a transaction are backfilled once, marked
-- source = 'legacy_backfill'. Nothing here copies a row twice: every step is
-- idempotent and keyed on legacy_id.
--
-- Take a database backup before applying this to production. The backfill at the
-- bottom runs automatically (it is a no-op on a second run).

-- ----------------------------------------------------------- provenance
alter table public.transactions add column if not exists legacy_id uuid;
alter table public.transactions add column if not exists source text not null default 'manual';
do $$ begin
  alter table public.transactions add constraint transactions_source_check
    check (source in ('manual', 'public_form', 'legacy_backfill', 'swish_commerce'));
exception when duplicate_object then null; end $$;
create unique index if not exists transactions_legacy_id_unique on public.transactions (legacy_id) where legacy_id is not null;
create index if not exists transactions_source_idx on public.transactions (source);

-- Rows created by the public registration form carry an AR-… reference.
update public.transactions set source = 'public_form' where source = 'manual' and provider_ref like 'AR-%';

-- New rows: link to the legacy gift by reference and label the source.
create or replace function public.tx_set_provenance() returns trigger
language plpgsql set search_path = public as $$
begin
  if NEW.source = 'manual' and NEW.provider_ref like 'AR-%' then NEW.source := 'public_form'; end if;
  if NEW.legacy_id is null and NEW.provider_ref like 'AR-%' then
    select d.id into NEW.legacy_id from donations d
    where d.reference = NEW.provider_ref and d.payment_plan_id is null
      and not exists (select 1 from transactions x where x.legacy_id = d.id);
  end if;
  return NEW;
end;
$$;
drop trigger if exists trg_tx_set_provenance on public.transactions;
create trigger trg_tx_set_provenance before insert on public.transactions
for each row execute function public.tx_set_provenance();

-- A legacy instalment payment created by the dashboard sync points back at its transaction.
create or replace function public.link_legacy_instalment() returns trigger
language plpgsql set search_path = public as $$
begin
  if NEW.recording_key is not null then
    update transactions set legacy_id = NEW.id
    where id = NEW.recording_key and legacy_id is null
      and not exists (select 1 from transactions x where x.legacy_id = NEW.id);
  end if;
  return NEW;
end;
$$;
drop trigger if exists trg_link_legacy_instalment on public.donations;
create trigger trg_link_legacy_instalment after insert on public.donations
for each row execute function public.link_legacy_instalment();

-- ------------------------------------------------------- system approver
-- A named record for rows nobody approved by hand. It is not an auth user and
-- has no credentials, so it cannot sign in. RLS is on with no policy: only the
-- service role can read it.
create table if not exists public.system_actors (
  id uuid primary key,
  name text not null unique,
  can_login boolean not null default false check (can_login = false),
  created_at timestamptz not null default now()
);
alter table public.system_actors enable row level security;
insert into public.system_actors (id, name) values ('00000000-0000-4000-8000-000000000001', 'System – migrering')
on conflict (id) do nothing;

-- ---------------------------------------------------------------- backfill
create or replace function public.backfill_legacy_donations() returns jsonb
language plpgsql set search_path = public as $$
declare
  sys constant uuid := '00000000-0000-4000-8000-000000000001';
  camp uuid; linked integer := 0; part integer := 0; inserted integer := 0; inserted_sek bigint := 0;
  mismatches integer;
begin
  perform pg_advisory_xact_lock(hashtext('backfill_legacy_donations'));

  -- 1. Link gifts that were already mirrored (never insert a second copy).
  with l as (
    update transactions t set legacy_id = d.id from donations d
    where t.legacy_id is null and d.payment_plan_id is null and t.provider_ref is not null and t.provider_ref = d.reference
      and not exists (select 1 from transactions x where x.legacy_id = d.id)
    returning 1) select count(*) into part from l;
  linked := part;
  with l as (
    update transactions t set legacy_id = d.id from donations d
    where t.legacy_id is null and d.recording_key = t.id
      and not exists (select 1 from transactions x where x.legacy_id = d.id)
    returning 1) select count(*) into part from l;
  linked := linked + part;

  -- 2. Confirmed legacy gifts with no transaction yet. The private main collection is
  -- created only when there is something to put in it (a fresh database gets no campaign).
  if exists (select 1 from donations d where d.status = 'confirmed' and not exists (select 1 from transactions x where x.legacy_id = d.id)) then
    insert into campaigns (slug, title, goal_sek, fund_type, status, pledges_count_public)
    values ('al-rahma-main', 'Al-Rahmas huvudinsamling', 1, 'building', 'draft', false)
    on conflict (slug) do nothing;
  end if;
  select id into camp from campaigns where slug = 'al-rahma-main';
  with ins as (
    insert into transactions (campaign_id, amount_sek, received_on, method, status, display_name, provider_ref,
                              created_at, approved_by, approved_at, source, legacy_id)
    select camp, d.amount_sek,
           coalesce(d.paid_on, (d.confirmed_at at time zone 'Europe/Stockholm')::date, (d.created_at at time zone 'Europe/Stockholm')::date),
           (case when d.method in ('swish', 'bank_transfer', 'cash', 'card') then d.method else 'bank_transfer' end)::tx_method,
           'confirmed',
           -- First name only, and only when the donor chose to be shown.
           case when coalesce(d.is_anonymous, true) then null
                else nullif(case when lower(split_part(trim(d.display_name), ' ', 1)) in ('anonymous', 'anonym') then '' else split_part(trim(d.display_name), ' ', 1) end, '') end,
           case when d.reference is not null and not exists (select 1 from transactions x where x.provider_ref = d.reference) then d.reference end,
           d.created_at, sys, coalesce(d.confirmed_at, d.created_at), 'legacy_backfill', d.id
    from donations d
    where d.status = 'confirmed' and not exists (select 1 from transactions x where x.legacy_id = d.id)
    returning amount_sek)
  select count(*), coalesce(sum(amount_sek), 0) into inserted, inserted_sek from ins;

  -- 3. Report (do not auto-fix): legacy says confirmed, the linked transaction does not.
  select count(*) into mismatches from donations d join transactions t on t.legacy_id = d.id
  where d.status = 'confirmed' and t.status <> 'confirmed';

  if linked + inserted > 0 then
    insert into audit_log (user_id, user_name, action, object_type, object_id, object_label, changes)
    values (sys, 'System – migrering', 'totals.backfill', 'migration', 'legacy_donations',
            'Äldre gåvor kopplade till transaktioner',
            jsonb_build_object('linked', jsonb_build_object('from', null, 'to', linked),
                               'inserted', jsonb_build_object('from', null, 'to', inserted),
                               'inserted_sek', jsonb_build_object('from', null, 'to', inserted_sek)));
  end if;
  return jsonb_build_object('linked', linked, 'inserted', inserted, 'inserted_sek', inserted_sek, 'status_mismatches', mismatches);
end;
$$;
revoke all on function public.backfill_legacy_donations() from public, anon, authenticated;
grant execute on function public.backfill_legacy_donations() to service_role;

-- ----------------------------------------------------------- homepage total
-- Public total = confirmed transactions in the main collection + the manual
-- opening balance ("Ingående saldo (före systemet)"). Aggregates only.
create or replace view public.homepage_totals as
select
  ct.goal_sek,
  ct.opening_raised_sek,
  coalesce(cs.confirmed_sek, 0)::bigint as confirmed_sek,
  (coalesce(cs.confirmed_sek, 0) + ct.opening_raised_sek)::bigint as raised_sek,
  now() as updated_at
from public.campaign_totals ct
left join public.campaigns c on c.slug = 'al-rahma-main'
left join public.campaign_stats cs on cs.campaign_id = c.id
where ct.id = 'main';
grant select on public.homepage_totals to anon, authenticated, service_role;

-- Saving the homepage settings now sets the opening balance against confirmed
-- transactions, not against the legacy counter.
create or replace function public.save_homepage_settings(
  payment jsonb, target_goal integer, target_raised bigint,
  expected_settings_at timestamptz, expected_totals_at timestamptz,
  actor uuid, actor_name text
) returns void language plpgsql set search_path = public as $$
declare old_settings campaign_settings%rowtype; old_totals campaign_totals%rowtype; confirmed bigint; changed_at timestamptz := clock_timestamp();
begin
  if not exists (select 1 from public.admins where user_id = actor and role = 'owner') then
    raise exception 'Owner required' using errcode = '42501';
  end if;
  select * into strict old_settings from public.campaign_settings where id = 'main' for update;
  select * into strict old_totals from public.campaign_totals where id = 'main' for update;
  select confirmed_sek into strict confirmed from public.homepage_totals;
  if old_settings.updated_at is distinct from expected_settings_at or old_totals.updated_at is distinct from expected_totals_at then
    raise exception 'Settings changed' using errcode = '40001';
  end if;
  if target_goal < 1 or target_goal > 1000000000 or target_raised < confirmed or target_raised > 1000000000 then
    raise exception 'Invalid amount' using errcode = '22023';
  end if;
  update public.campaign_settings set
    swish_number = payment->>'swish_number', paypal_link = payment->>'paypal_link', card_link = payment->>'card_link',
    bankgiro = payment->>'bankgiro', plusgiro = payment->>'plusgiro', iban = payment->>'iban', bic = payment->>'bic',
    account_holder = payment->>'account_holder', bank_name = payment->>'bank_name', account_number = payment->>'account_number',
    show_qr_codes = coalesce((payment->>'show_qr_codes')::boolean, show_qr_codes),
    show_bank_transfer = coalesce((payment->>'show_bank_transfer')::boolean, show_bank_transfer),
    paypal_placeholder = false,
    -- A QR uploaded for an old recipient must never override a new recipient.
    swish_qr_url = case when payment ? 'swish_qr_url' then payment->>'swish_qr_url' when regexp_replace(swish_number, '\D', '', 'g') is distinct from regexp_replace(payment->>'swish_number', '\D', '', 'g') then '' else swish_qr_url end,
    paypal_qr_url = case when payment ? 'paypal_qr_url' then payment->>'paypal_qr_url' when paypal_link is distinct from payment->>'paypal_link' then '' else paypal_qr_url end,
    updated_at = changed_at where id = 'main';
  -- Tell the opening-balance audit trigger who is acting (transaction-local).
  perform set_config('app.actor_id', actor::text, true);
  perform set_config('app.actor_name', coalesce(actor_name, ''), true);
  update public.campaign_totals set goal_sek = target_goal, opening_raised_sek = target_raised - confirmed, updated_at = changed_at where id = 'main';
  insert into public.audit_log(user_id, user_name, action, object_type, object_id, object_label, changes)
  values (actor, actor_name, 'homepage.update', 'homepage', 'main', 'Hemsidans inställningar', jsonb_build_object(
    'payment', jsonb_build_object('from', to_jsonb(old_settings) - array['transparency_files','paused_message'], 'to', payment),
    'goal_sek', jsonb_build_object('from', old_totals.goal_sek, 'to', target_goal),
    'displayed_raised_sek', jsonb_build_object('from', confirmed + old_totals.opening_raised_sek, 'to', target_raised)
  ));
end;
$$;
revoke all on function public.save_homepage_settings(jsonb, integer, bigint, timestamptz, timestamptz, uuid, text) from public, anon, authenticated;
grant execute on function public.save_homepage_settings(jsonb, integer, bigint, timestamptz, timestamptz, uuid, text) to service_role;

-- --------------------------------------------- opening balance is always audited
create or replace function public.audit_opening_balance() returns trigger
language plpgsql set search_path = public as $$
declare who uuid := nullif(current_setting('app.actor_id', true), '')::uuid;
begin
  if NEW.opening_raised_sek is distinct from OLD.opening_raised_sek then
    insert into audit_log (user_id, user_name, action, object_type, object_id, object_label, changes)
    values (who, coalesce(nullif(current_setting('app.actor_name', true), ''), case when who is null then 'Databas' end),
            'opening_balance.change', 'homepage', 'main', 'Ingående saldo (före systemet)',
            jsonb_build_object('opening_raised_sek', jsonb_build_object('from', OLD.opening_raised_sek, 'to', NEW.opening_raised_sek)));
  end if;
  return NEW;
end;
$$;
drop trigger if exists trg_audit_opening_balance on public.campaign_totals;
create trigger trg_audit_opening_balance after update of opening_raised_sek on public.campaign_totals
for each row execute function public.audit_opening_balance();

-- ----------------------------------------------------------- reconciliation
-- Used by `npm run check:totals`. Every *_diff value must be 0.
create or replace function public.check_totals() returns jsonb
language sql stable set search_path = public as $$
  with main as (select id from campaigns where slug = 'al-rahma-main'),
  legacy as (
    select coalesce(sum(amount_sek) filter (where status = 'confirmed'), 0)::bigint as confirmed_sek,
           count(*) filter (where status = 'confirmed' and not exists (select 1 from transactions t where t.legacy_id = donations.id)) as unlinked
    from donations),
  linked as (
    select coalesce(sum(t.amount_sek) filter (where t.status = 'confirmed'), 0)::bigint as confirmed_sek
    from transactions t where t.legacy_id is not null),
  extra as (
    select coalesce(sum(t.amount_sek) filter (where t.legacy_id is null and t.source <> 'swish_commerce' and t.campaign_id = (select id from main)), 0)::bigint as manual_sek,
           coalesce(sum(t.amount_sek) filter (where t.source = 'swish_commerce' and t.campaign_id = (select id from main)), 0)::bigint as swish_sek,
           coalesce(sum(t.amount_sek) filter (where t.campaign_id <> (select id from main)), 0)::bigint as other_campaigns_sek
    from transactions t where t.status = 'confirmed'),
  ct as (select raised_sek, opening_raised_sek from campaign_totals where id = 'main'),
  hp as (select raised_sek from homepage_totals)
  select jsonb_build_object(
    'legacy_counter_diff', (select ct.raised_sek from ct) - (select confirmed_sek from legacy),
    'linked_diff', (select confirmed_sek from legacy) - (select confirmed_sek from linked),
    'unlinked_confirmed_donations', (select unlinked from legacy),
    'homepage_diff', (select raised_sek from hp) - ((select ct.raised_sek + ct.opening_raised_sek from ct) + (select manual_sek + swish_sek from extra)),
    'info', jsonb_build_object(
      'legacy_confirmed_sek', (select confirmed_sek from legacy),
      'linked_confirmed_sek', (select confirmed_sek from linked),
      'opening_balance_sek', (select opening_raised_sek from ct),
      'manual_transactions_sek', (select manual_sek from extra),
      'swish_sek', (select swish_sek from extra),
      'other_campaigns_sek', (select other_campaigns_sek from extra),
      'old_homepage_total_sek', (select ct.raised_sek + ct.opening_raised_sek from ct),
      'new_homepage_total_sek', (select raised_sek from hp)));
$$;
revoke all on function public.check_totals() from public, anon, authenticated;
grant execute on function public.check_totals() to service_role;

-- Run the backfill. Safe to repeat: a second run changes nothing.
select public.backfill_legacy_donations();
