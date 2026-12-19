-- Swish Handel toggle (step 11). Safe to run twice; runs on every database.
-- The homepage reads campaign_settings on the server with the service role, so the new column
-- needs NO anon grant (campaign_settings has column-level public grants; this column stays private).
alter table public.campaign_settings
  add column if not exists swish_commerce_enabled boolean not null default false;

-- E-commerce requests: HMAC of the payer's number (never the number itself) for rate limiting and support.
alter table public.transactions add column if not exists payer_phone_hash text;
create index if not exists transactions_payer_phone_hash_idx on public.transactions (payer_phone_hash, created_at) where payer_phone_hash is not null;

-- How many Swish requests this number started in the last hour (limit: 3).
create or replace function public.swish_phone_attempts(p_hash text) returns integer
language sql stable security invoker set search_path = public as $$
  select count(*)::integer from public.transactions
  where payer_phone_hash = p_hash and created_at > now() - interval '1 hour';
$$;
revoke all on function public.swish_phone_attempts(text) from public, anon, authenticated;
grant execute on function public.swish_phone_attempts(text) to service_role;

-- Same owner-only, audited save as before. New: swish_commerce_enabled, with its own
-- audit row (homepage.swish_commerce) holding before/after, written only when the value changes.
create or replace function public.save_homepage_settings(
  payment jsonb, target_goal integer, target_raised bigint,
  expected_settings_at timestamptz, expected_totals_at timestamptz,
  actor uuid, actor_name text
) returns void language plpgsql set search_path = public as $$
declare old_settings campaign_settings%rowtype; old_totals campaign_totals%rowtype; confirmed bigint; changed_at timestamptz := clock_timestamp(); new_commerce boolean;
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
  new_commerce := coalesce((payment->>'swish_commerce_enabled')::boolean, old_settings.swish_commerce_enabled);
  update public.campaign_settings set
    swish_number = payment->>'swish_number', paypal_link = payment->>'paypal_link', card_link = payment->>'card_link',
    bankgiro = payment->>'bankgiro', plusgiro = payment->>'plusgiro', iban = payment->>'iban', bic = payment->>'bic',
    account_holder = payment->>'account_holder', bank_name = payment->>'bank_name', account_number = payment->>'account_number',
    show_qr_codes = coalesce((payment->>'show_qr_codes')::boolean, show_qr_codes),
    show_bank_transfer = coalesce((payment->>'show_bank_transfer')::boolean, show_bank_transfer),
    swish_commerce_enabled = new_commerce,
    paypal_placeholder = false,
    -- A QR uploaded for an old recipient must never override a new recipient.
    swish_qr_url = case when payment ? 'swish_qr_url' then payment->>'swish_qr_url' when regexp_replace(swish_number, '\D', '', 'g') is distinct from regexp_replace(payment->>'swish_number', '\D', '', 'g') then '' else swish_qr_url end,
    paypal_qr_url = case when payment ? 'paypal_qr_url' then payment->>'paypal_qr_url' when paypal_link is distinct from payment->>'paypal_link' then '' else paypal_qr_url end,
    updated_at = changed_at where id = 'main';
  perform set_config('app.actor_id', actor::text, true);
  perform set_config('app.actor_name', coalesce(actor_name, ''), true);
  update public.campaign_totals set goal_sek = target_goal, opening_raised_sek = target_raised - confirmed, updated_at = changed_at where id = 'main';
  insert into public.audit_log(user_id, user_name, action, object_type, object_id, object_label, changes)
  values (actor, actor_name, 'homepage.update', 'homepage', 'main', 'Hemsidans inställningar', jsonb_build_object(
    'payment', jsonb_build_object('from', to_jsonb(old_settings) - array['transparency_files','paused_message'], 'to', payment),
    'goal_sek', jsonb_build_object('from', old_totals.goal_sek, 'to', target_goal),
    'displayed_raised_sek', jsonb_build_object('from', confirmed + old_totals.opening_raised_sek, 'to', target_raised)
  ));
  if new_commerce is distinct from old_settings.swish_commerce_enabled then
    insert into public.audit_log(user_id, user_name, action, object_type, object_id, object_label, changes)
    values (actor, actor_name, 'homepage.swish_commerce', 'homepage', 'main', 'Swish Handel',
      jsonb_build_object('swish_commerce_enabled', jsonb_build_object('from', old_settings.swish_commerce_enabled, 'to', new_commerce)));
  end if;
end;
$$;
revoke all on function public.save_homepage_settings(jsonb, integer, bigint, timestamptz, timestamptz, uuid, text) from public, anon, authenticated;
grant execute on function public.save_homepage_settings(jsonb, integer, bigint, timestamptz, timestamptz, uuid, text) to service_role;
