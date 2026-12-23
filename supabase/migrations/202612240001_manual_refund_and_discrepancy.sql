-- Manual refunds and payment discrepancies ("avvikelse").
--
-- * A refund is paid back through the bank by staff; the system only RECORDS it (who, when, amount, comment).
--   There is no Swish refund call anywhere. Full refunds only: amount must equal the transaction's amount.
-- * A discrepancy means "Swish/provider says PAID, but the money is not on the bank statement". While it is
--   open the transaction does not count in campaign_stats / homepage_totals. Resolving needs a DIFFERENT
--   person than the one who marked it (enforced here, in the database).
-- * Every change goes through the functions below and is written to the append-only audit_log.
--
-- No new enum values are needed (tx_status already has 'refunded'). Safe to run twice.

alter table public.transactions
  add column if not exists refund_amount_sek integer,
  add column if not exists refunded_on date,
  add column if not exists refunded_by uuid,
  add column if not exists refunded_by_name text,
  add column if not exists refunded_at timestamptz,
  add column if not exists discrepancy boolean not null default false,
  add column if not exists discrepancy_note text,
  add column if not exists discrepancy_by uuid,
  add column if not exists discrepancy_by_name text,
  add column if not exists discrepancy_at timestamptz;

alter table public.transactions drop constraint if exists transactions_full_refund_only;
alter table public.transactions add constraint transactions_full_refund_only
  check (refund_amount_sek is null or refund_amount_sek = amount_sek);
alter table public.transactions drop constraint if exists transactions_discrepancy_signed;
alter table public.transactions add constraint transactions_discrepancy_signed
  check (not discrepancy or (discrepancy_note is not null and discrepancy_by is not null and discrepancy_at is not null));

create index if not exists transactions_open_discrepancy_idx on public.transactions (discrepancy_at) where discrepancy;

-- ------------------------------------------------------------------ four eyes
-- Whatever path touches the row (also the service role), a discrepancy can only be cleared by a named actor
-- who is not the person who marked it. The functions below set app.actor_id for the transaction.
create or replace function public.guard_discrepancy_resolution() returns trigger
language plpgsql set search_path = public as $$
declare who uuid := nullif(current_setting('app.actor_id', true), '')::uuid;
begin
  if OLD.discrepancy and not NEW.discrepancy then
    if who is null then raise exception 'Avvikelsen kan bara lösas av en inloggad användare' using errcode = '42501'; end if;
    if who = OLD.discrepancy_by then raise exception 'Den som markerade avvikelsen får inte lösa den' using errcode = '42501'; end if;
  end if;
  return NEW;
end;
$$;
drop trigger if exists trg_guard_discrepancy_resolution on public.transactions;
create trigger trg_guard_discrepancy_resolution before update of discrepancy on public.transactions
for each row execute function public.guard_discrepancy_resolution();

-- --------------------------------------------------------------------- helpers
create or replace function public.admin_actor(p_actor uuid, p_owner boolean default false) returns text
language plpgsql stable set search_path = public as $$
declare a admins%rowtype;
begin
  select * into a from admins where user_id = p_actor;
  if not found then raise exception 'Du är inte admin' using errcode = '42501'; end if;
  if p_owner and a.role <> 'owner' then raise exception 'Endast Owner får göra det här' using errcode = '42501'; end if;
  return coalesce(nullif(trim(a.full_name), ''), 'Admin');
end;
$$;
revoke all on function public.admin_actor(uuid, boolean) from public, anon, authenticated;
grant execute on function public.admin_actor(uuid, boolean) to service_role;

-- ------------------------------------------------------------- manual refund
-- Owner only. The refund was paid back through the bank; this records it. Takes the WHOLE transaction out of the total.
create or replace function public.register_manual_refund(p_tx uuid, p_actor uuid, p_refunded_on date, p_amount integer, p_comment text, p_ip text default null)
returns void language plpgsql set search_path = public as $$
declare t transactions%rowtype; nm text; why text := trim(coalesce(p_comment, ''));
begin
  nm := admin_actor(p_actor, true);
  if length(why) < 3 then raise exception 'Ange en kommentar.' using errcode = '22023'; end if;
  if p_refunded_on is null then raise exception 'Ange datum.' using errcode = '22023'; end if;
  if p_refunded_on > (now() at time zone 'Europe/Stockholm')::date then raise exception 'Datumet får inte ligga i framtiden.' using errcode = '22023'; end if;
  select * into t from transactions where id = p_tx for update;
  if not found then raise exception 'Transaktionen finns inte.' using errcode = 'P0002'; end if;
  if t.status <> 'confirmed' then raise exception 'Bara bekräftade transaktioner kan återbetalas.' using errcode = '22023'; end if;
  if t.discrepancy then raise exception 'Lös avvikelsen innan du registrerar en återbetalning.' using errcode = '22023'; end if;
  if p_amount is distinct from t.amount_sek then raise exception 'Endast hel återbetalning stöds just nu.' using errcode = '22023'; end if;

  update transactions set status = 'refunded', refund_reason = why, refund_amount_sek = p_amount, refunded_on = p_refunded_on,
    refunded_by = p_actor, refunded_by_name = nm, refunded_at = now()
  where id = p_tx;
  insert into audit_log (user_id, user_name, action, object_type, object_id, object_label, changes, ip)
  values (p_actor, nm, 'transaction.manual_refund', 'transaction', p_tx::text, t.amount_sek || ' kr', jsonb_build_object(
    'status', jsonb_build_object('from', 'confirmed', 'to', 'refunded'),
    'refunded_on', jsonb_build_object('from', null, 'to', p_refunded_on),
    'refund_amount_sek', jsonb_build_object('from', null, 'to', p_amount),
    'comment', jsonb_build_object('from', null, 'to', why)), p_ip);
end;
$$;
revoke all on function public.register_manual_refund(uuid, uuid, date, integer, text, text) from public, anon, authenticated;
grant execute on function public.register_manual_refund(uuid, uuid, date, integer, text, text) to service_role;

-- ---------------------------------------------------------------- discrepancy
create or replace function public.mark_transaction_discrepancy(p_tx uuid, p_actor uuid, p_comment text, p_ip text default null)
returns void language plpgsql set search_path = public as $$
declare t transactions%rowtype; nm text; why text := trim(coalesce(p_comment, ''));
begin
  nm := admin_actor(p_actor);
  if length(why) < 3 then raise exception 'Ange en kommentar.' using errcode = '22023'; end if;
  select * into t from transactions where id = p_tx for update;
  if not found then raise exception 'Transaktionen finns inte.' using errcode = 'P0002'; end if;
  if t.status <> 'confirmed' then raise exception 'Bara bekräftade transaktioner kan markeras som avvikelse.' using errcode = '22023'; end if;
  if t.discrepancy then raise exception 'Transaktionen har redan en öppen avvikelse.' using errcode = '22023'; end if;
  update transactions set discrepancy = true, discrepancy_note = why, discrepancy_by = p_actor, discrepancy_by_name = nm, discrepancy_at = now() where id = p_tx;
  insert into audit_log (user_id, user_name, action, object_type, object_id, object_label, changes, ip)
  values (p_actor, nm, 'transaction.discrepancy_mark', 'transaction', p_tx::text, t.amount_sek || ' kr', jsonb_build_object(
    'discrepancy', jsonb_build_object('from', false, 'to', true), 'comment', jsonb_build_object('from', null, 'to', why)), p_ip);
end;
$$;
revoke all on function public.mark_transaction_discrepancy(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.mark_transaction_discrepancy(uuid, uuid, text, text) to service_role;

create or replace function public.resolve_transaction_discrepancy(p_tx uuid, p_actor uuid, p_comment text, p_ip text default null)
returns void language plpgsql set search_path = public as $$
declare t transactions%rowtype; nm text; why text := trim(coalesce(p_comment, ''));
begin
  nm := admin_actor(p_actor);
  if length(why) < 3 then raise exception 'Ange en kommentar.' using errcode = '22023'; end if;
  select * into t from transactions where id = p_tx for update;
  if not found then raise exception 'Transaktionen finns inte.' using errcode = 'P0002'; end if;
  if not t.discrepancy then raise exception 'Transaktionen har ingen öppen avvikelse.' using errcode = '22023'; end if;
  if t.discrepancy_by = p_actor then raise exception 'Den som markerade avvikelsen får inte lösa den.' using errcode = '42501'; end if;
  perform set_config('app.actor_id', p_actor::text, true);
  update transactions set discrepancy = false, discrepancy_note = null, discrepancy_by = null, discrepancy_by_name = null, discrepancy_at = null where id = p_tx;
  -- The marker's note and name stay in the history: the audit_log entry of the marking is append-only, and is repeated here.
  insert into audit_log (user_id, user_name, action, object_type, object_id, object_label, changes, ip)
  values (p_actor, nm, 'transaction.discrepancy_resolve', 'transaction', p_tx::text, t.amount_sek || ' kr', jsonb_build_object(
    'discrepancy', jsonb_build_object('from', true, 'to', false),
    'marked_by', jsonb_build_object('from', t.discrepancy_by_name, 'to', null),
    'marked_note', jsonb_build_object('from', t.discrepancy_note, 'to', null),
    'comment', jsonb_build_object('from', null, 'to', why)), p_ip);
end;
$$;
revoke all on function public.resolve_transaction_discrepancy(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.resolve_transaction_discrepancy(uuid, uuid, text, text) to service_role;

-- ------------------------------------------------------------------- totals
-- A confirmed transaction with an open discrepancy does not count. (Same view as before plus `and not discrepancy`.)
create or replace view public.campaign_stats with (security_invoker = true) as
select
  c.id as campaign_id,
  coalesce(tx.confirmed_sek, 0)::int as confirmed_sek,
  coalesce(tx.gifts, 0)::int as gifts,
  coalesce(tx.donors, 0)::int as donors,
  coalesce(pl.outstanding_sek, 0)::int as pledged_outstanding_sek
from public.campaigns c
left join (
  select campaign_id,
         sum(amount_sek) as confirmed_sek,
         count(*) as gifts,
         count(distinct coalesce(donor_id::text, id::text)) as donors
  from public.transactions where status = 'confirmed' and not discrepancy group by campaign_id
) tx on tx.campaign_id = c.id
left join (
  select campaign_id, sum(outstanding_sek) as outstanding_sek
  from public.installment_balances where pledge_status = 'active' group by campaign_id
) pl on pl.campaign_id = c.id;

-- check_totals: a discrepant payment stays in the legacy counter and in `linked` (the donation is still confirmed),
-- but is subtracted from the expected homepage total. Every *_diff must still be 0.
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
           coalesce(sum(t.amount_sek) filter (where t.source = 'swish_commerce' and t.legacy_id is null and t.campaign_id = (select id from main)), 0)::bigint as swish_sek,
           coalesce(sum(t.amount_sek) filter (where t.campaign_id <> (select id from main)), 0)::bigint as other_campaigns_sek,
           coalesce(sum(t.amount_sek) filter (where t.discrepancy and t.campaign_id = (select id from main)), 0)::bigint as discrepancy_sek,
           count(*) filter (where t.discrepancy) as discrepancy_count
    from transactions t where t.status = 'confirmed'),
  ct as (select raised_sek, opening_raised_sek from campaign_totals where id = 'main'),
  hp as (select raised_sek from homepage_totals)
  select jsonb_build_object(
    'legacy_counter_diff', (select ct.raised_sek from ct) - (select confirmed_sek from legacy),
    'linked_diff', (select confirmed_sek from legacy) - (select confirmed_sek from linked),
    'unlinked_confirmed_donations', (select unlinked from legacy),
    'homepage_diff', (select raised_sek from hp) - ((select ct.raised_sek + ct.opening_raised_sek from ct) + (select manual_sek + swish_sek - discrepancy_sek from extra)),
    'info', jsonb_build_object(
      'legacy_confirmed_sek', (select confirmed_sek from legacy),
      'linked_confirmed_sek', (select confirmed_sek from linked),
      'opening_balance_sek', (select opening_raised_sek from ct),
      'manual_transactions_sek', (select manual_sek from extra),
      'swish_sek', (select swish_sek from extra),
      'other_campaigns_sek', (select other_campaigns_sek from extra),
      'open_discrepancies', (select discrepancy_count from extra),
      'open_discrepancy_sek', (select discrepancy_sek from extra),
      'old_homepage_total_sek', (select ct.raised_sek + ct.opening_raised_sek from ct),
      'new_homepage_total_sek', (select raised_sek from hp)));
$$;
revoke all on function public.check_totals() from public, anon, authenticated;
grant execute on function public.check_totals() to service_role;
