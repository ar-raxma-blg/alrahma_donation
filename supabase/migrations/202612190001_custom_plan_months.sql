-- Allow any plan length from 1 to 60 months (was 2, 6, 12).
-- Postgres stores "months in (2,6,12)" as "= ANY (ARRAY[...])", so match on any check mentioning months.
do $$
declare c text;
begin
  for c in select conname from pg_constraint
    where conrelid = 'payment_plans'::regclass and contype = 'c' and pg_get_constraintdef(oid) ~* '\mmonths\M' loop
    execute format('alter table payment_plans drop constraint %I', c);
  end loop;
end $$;
alter table payment_plans add constraint payment_plans_months_check check (months between 1 and 60);
