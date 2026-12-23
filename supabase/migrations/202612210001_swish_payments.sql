-- Swish Commerce payment requests. One row per request; the donation stays 'pending' until the callback confirms it.
-- Service-role only: RLS on, no policies.
create table if not exists public.swish_payments (
  id uuid primary key default gen_random_uuid(),
  donation_id uuid not null references public.donations(id) on delete cascade,
  instruction_id text not null unique check (instruction_id ~ '^[0-9A-F]{32}$'),
  payee_reference text not null,
  callback_id_hash text not null,
  payer_phone_hash text,
  amount_sek integer not null check (amount_sek between 10 and 100000),
  status text not null default 'pending' check (status in ('pending','confirmed','failed','cancelled')),
  error_code text,
  swish_payment_reference text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists swish_payments_phone_idx on public.swish_payments (payer_phone_hash, created_at);
alter table public.swish_payments enable row level security;
