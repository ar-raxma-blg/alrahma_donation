-- Swish Handel -> transactions (PR C).
--
-- A confirmed Swish payment becomes exactly ONE transactions row (source 'swish_commerce'), keyed on the
-- legacy donation (legacy_id), so the admin Transaktioner list and the homepage total both see it and it is
-- counted once: the donation moves the legacy counter, the linked transaction moves the new total, and
-- check_totals() stays at zero. Callback, status check and cron can all call this; repeats change nothing.
-- Safe to re-run.

create or replace function public.settle_swish_donation(p_donation uuid, p_state text, p_ref text default null) returns text
language plpgsql set search_path = public as $$
declare
  d donations%rowtype; camp uuid; cur tx_status; ref text;
begin
  if p_state not in ('confirmed', 'rejected') then raise exception 'invalid state' using errcode = '22023'; end if;
  perform pg_advisory_xact_lock(hashtext('settle_swish_donation:' || p_donation::text));
  select * into d from donations where id = p_donation and method = 'swish';
  if not found then raise exception 'swish donation not found' using errcode = 'P0002'; end if;
  select status into cur from transactions where legacy_id = p_donation;

  if p_state = 'rejected' then
    update donations set status = 'rejected', confirmed_at = null where id = p_donation and status = 'pending';
    update transactions set status = 'rejected' where legacy_id = p_donation and status in ('pending_provider', 'awaiting_approval');
    return 'rejected';
  end if;

  -- A refunded payment is final: a repeated PAID must not bring it back.
  if cur = 'refunded' then return 'refunded'; end if;

  update donations set status = 'confirmed', confirmed_at = coalesce(confirmed_at, now()) where id = p_donation and status in ('pending', 'rejected');

  insert into campaigns (slug, title, goal_sek, fund_type, status, pledges_count_public)
  values ('al-rahma-main', 'Al-Rahmas huvudinsamling', 1, 'building', 'draft', false)
  on conflict (slug) do nothing;
  select id into camp from campaigns where slug = 'al-rahma-main';

  ref := coalesce(nullif(p_ref, ''), (select payee_reference from swish_payments where donation_id = p_donation limit 1));
  if ref is not null and exists (select 1 from transactions x where x.provider_ref = ref and x.legacy_id is distinct from p_donation) then ref := null; end if;

  insert into transactions (campaign_id, amount_sek, received_on, method, status, display_name, provider_ref, approved_at, source, legacy_id)
  values (camp, d.amount_sek, (now() at time zone 'Europe/Stockholm')::date, 'swish', 'confirmed',
          -- First name only, and only when the donor chose to be shown.
          case when coalesce(d.is_anonymous, true) then null
               else nullif(case when lower(split_part(trim(d.display_name), ' ', 1)) in ('anonymous', 'anonym') then '' else split_part(trim(d.display_name), ' ', 1) end, '') end,
          ref, now(), 'swish_commerce', p_donation)
  on conflict (legacy_id) where legacy_id is not null do update
    set status = 'confirmed', approved_at = coalesce(transactions.approved_at, now()),
        provider_ref = coalesce(transactions.provider_ref, excluded.provider_ref)
    where transactions.status in ('pending_provider', 'awaiting_approval', 'rejected');
  return 'confirmed';
end;
$$;
revoke all on function public.settle_swish_donation(uuid, text, text) from public, anon, authenticated;
grant execute on function public.settle_swish_donation(uuid, text, text) to service_role;

-- Staff refund or reject a Swish payment in Transaktioner: the legacy donation follows, so the legacy
-- counter, the public feed and check_totals stay in step (the AR-… sync does not match Swish rows).
create or replace function public.sync_swish_payment() returns trigger
language plpgsql set search_path = public as $$
begin
  if NEW.status = OLD.status or NEW.source <> 'swish_commerce' or NEW.legacy_id is null then return NEW; end if;
  if NEW.status = 'confirmed' then
    update donations set status = 'confirmed', confirmed_at = coalesce(confirmed_at, now()) where id = NEW.legacy_id and status <> 'confirmed';
  elsif OLD.status = 'confirmed' then
    update donations set status = 'rejected', confirmed_at = null where id = NEW.legacy_id and status <> 'rejected';
  end if;
  return NEW;
end;
$$;
drop trigger if exists trg_sync_swish_payment on public.transactions;
create trigger trg_sync_swish_payment after update of status on public.transactions
for each row execute function public.sync_swish_payment();

-- check_totals: a Swish row that is linked to its donation is not an extra on top of the legacy counter.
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
           -- A Swish payment linked to its donation (legacy_id) is already in the legacy counter and in `linked`;
           -- only a Swish row WITHOUT a legacy donation is an extra on top of the counter.
           coalesce(sum(t.amount_sek) filter (where t.source = 'swish_commerce' and t.legacy_id is null and t.campaign_id = (select id from main)), 0)::bigint as swish_sek,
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
