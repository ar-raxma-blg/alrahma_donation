-- Swish Handel (step 11): an E-commerce donation (MSS test payer) counts once, only after confirmation.
BEGIN;
do $$
declare
  camp uuid; r jsonb; before_total bigint; hash constant text := 'test-hash-4671234768';
begin
  insert into campaigns (slug, title, goal_sek, fund_type, status, pledges_count_public)
  values ('al-rahma-main', 'Al-Rahmas huvudinsamling', 1, 'building', 'draft', false) on conflict (slug) do nothing;
  select id into camp from campaigns where slug = 'al-rahma-main';
  if not (select accepts_donations and not listed from campaigns where id = camp) then raise exception 'Homepage collection must accept gifts and stay unlisted'; end if;
  select confirmed_sek into before_total from homepage_totals;
  r := start_swish_donation(camp, 250, null, 'browser-hash-1', repeat('A', 32), 'cb-hash', 'REF12345', null, '46701234567', false, false);
  if (select count(*) from transactions where id = (r->>'id')::uuid and status = 'pending_provider' and donor_id is null) <> 1 then
    raise exception 'Request should be pending_provider, with no donor (no SMS consent, so no number kept)';
  end if;
  update transactions set payer_phone_hash = hash where id = (r->>'id')::uuid;
  if (select confirmed_sek from homepage_totals) <> before_total then raise exception 'Pending request counted'; end if;
  if swish_phone_attempts(hash) <> 1 then raise exception 'Attempt not counted'; end if;
  if swish_phone_attempts('other') <> 0 then raise exception 'Other number counted'; end if;
  update transactions set status = 'confirmed' where id = (r->>'id')::uuid;
  update transactions set status = 'confirmed' where id = (r->>'id')::uuid; -- callback delivered twice
  if (select confirmed_sek from homepage_totals) <> before_total + 250 then raise exception 'Total must rise by exactly the amount, once'; end if;
  if has_function_privilege('anon', 'swish_phone_attempts(text)', 'execute') then raise exception 'Public may read attempts'; end if;
end; $$;
ROLLBACK;
