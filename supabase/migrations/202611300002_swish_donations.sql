-- Swish Commerce, phase 2 (part 2): start a donation.
-- A donor-started Swish payment is a transactions row in status pending_provider.
-- It counts toward totals only after the callback confirms PAID (phase 3).
-- Requires 202611300001_tx_status_values.sql to be committed first.

-- "Visible as a campaign page" (listed) and "can receive gifts" (accepts_donations) are separate.
alter table public.campaigns add column if not exists accepts_donations boolean not null default false;
alter table public.campaigns add column if not exists listed boolean not null default true;
-- Campaigns that are published today keep receiving gifts.
update public.campaigns set accepts_donations = true where status = 'published' and accepts_donations = false;
-- The homepage collection (al-rahma-main) is a draft, off the public campaign list, but takes
-- Swish gifts. It is created lazily by several writers, so a trigger sets the two flags whenever
-- it is created; existing rows are updated below.
create or replace function public.main_collection_defaults() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.slug = 'al-rahma-main' then new.accepts_donations := true; new.listed := false; end if;
  return new;
end;
$$;
drop trigger if exists trg_main_collection_defaults on public.campaigns;
create trigger trg_main_collection_defaults before insert on public.campaigns
  for each row execute function public.main_collection_defaults();
update public.campaigns set accepts_donations = true, listed = false where slug = 'al-rahma-main';

alter table public.transactions add column if not exists swish_instruction_id text unique;
-- sha256 of the callbackIdentifier we sent; the identifier itself is never stored.
alter table public.transactions add column if not exists swish_callback_hash text;
-- payeePaymentReference: our short reference, e.g. D7K2QX9M.
alter table public.transactions add column if not exists swish_reference text unique;
alter table public.transactions add column if not exists failure_reason text;
-- sha256 of the donor's browser-session cookie: at most one open request per session.
alter table public.transactions add column if not exists browser_hash text;
alter table public.transactions add column if not exists consent_show_name boolean not null default false;
create index if not exists transactions_browser_pending_idx on public.transactions (browser_hash) where status = 'pending_provider';

-- The single place that decides whether a campaign can receive a gift.
-- Allowed when: accepts_donations, not paused or ended (status), inside its dates, and, for the
-- homepage collection (al-rahma-main), the homepage is live (campaign_settings.is_live).
create or replace function public.campaign_accepts_donations(c public.campaigns) returns boolean
language sql stable security invoker set search_path = public as $$
  select c.accepts_donations
     and c.status in ('draft', 'published')
     and (c.ends_on is null or c.ends_on >= current_date)
     and (c.starts_on is null or c.starts_on <= current_date)
     and (c.slug <> 'al-rahma-main' or coalesce((select s.is_live from public.campaign_settings s where s.id = 'main'), true));
$$;

-- Creates our record first (campaign check, donor, one open request per session).
-- Errors: P0002 unknown campaign, P0409 campaign closed or ended, P0422 bad instalment.
create or replace function public.start_swish_donation(
  p_campaign uuid, p_amount_sek integer, p_installment uuid, p_browser_hash text,
  p_instruction_id text, p_callback_hash text, p_reference text,
  p_name text, p_phone text, p_consent_sms boolean, p_consent_name boolean
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare camp campaigns%rowtype; donor uuid; tx uuid; first_name text;
begin
  if p_amount_sek < 10 or p_amount_sek > 100000 then raise exception 'Invalid amount' using errcode = '22023'; end if;
  select * into camp from campaigns where id = p_campaign;
  if not found then raise exception 'Unknown campaign' using errcode = 'P0002'; end if;
  if not campaign_accepts_donations(camp) then
    raise exception 'Campaign is not accepting donations' using errcode = 'P0409';
  end if;
  if p_installment is not null and not exists (
    select 1 from pledge_installments i join pledges p on p.id = i.pledge_id
    where i.id = p_installment and p.campaign_id = p_campaign and p.status = 'active'
      and not exists (select 1 from transactions t where t.installment_id = i.id and t.status = 'confirmed')
  ) then raise exception 'Invalid instalment' using errcode = 'P0422'; end if;

  -- Serialize per browser session, then replace any earlier open request.
  perform pg_advisory_xact_lock(hashtextextended(p_browser_hash, 0));
  update transactions set status = 'cancelled', failure_reason = 'replaced'
  where method = 'swish' and status = 'pending_provider' and browser_hash = p_browser_hash;

  -- A phone number is only kept when the donor agreed to be contacted by SMS.
  if p_phone is not null and p_consent_sms then
    insert into donor_profiles (full_name, phone) values (coalesce(nullif(trim(p_name), ''), 'Swish-givare'), p_phone) returning id into donor;
    insert into donor_consents (donor_id, purpose, granted, source) values
      (donor, 'storage', true, 'form'), (donor, 'contact_sms', true, 'form'),
      (donor, 'show_first_name', coalesce(p_consent_name, false), 'form');
  end if;
  first_name := case when coalesce(p_consent_name, false) then nullif(split_part(trim(coalesce(p_name, '')), ' ', 1), '') end;

  insert into transactions (campaign_id, amount_sek, method, status, donor_id, display_name, installment_id,
                            consent_show_name, swish_instruction_id, swish_callback_hash, swish_reference, browser_hash, source)
  values (p_campaign, p_amount_sek, 'swish', 'pending_provider', donor, first_name, p_installment,
          coalesce(p_consent_name, false), p_instruction_id, p_callback_hash, p_reference, p_browser_hash, 'swish_commerce')
  returning id into tx;
  return jsonb_build_object('id', tx, 'slug', camp.slug);
end;
$$;
revoke all on function public.start_swish_donation(uuid, integer, uuid, text, text, text, text, text, text, boolean, boolean) from public, anon, authenticated;
grant execute on function public.start_swish_donation(uuid, integer, uuid, text, text, text, text, text, text, boolean, boolean) to service_role;
revoke all on function public.campaign_accepts_donations(public.campaigns) from public, anon, authenticated;
grant execute on function public.campaign_accepts_donations(public.campaigns) to service_role;
