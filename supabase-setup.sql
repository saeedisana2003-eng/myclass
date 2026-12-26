-- MyClass multi-teacher setup
-- Run this once in Supabase Dashboard > SQL Editor > New query > Run.
-- Safe to run again. The old single-user table (myclass_state) is left
-- untouched; its data is NOT deleted and NOT moved automatically.

-- One row per teacher: user_id is the Supabase Auth user id,
-- data is that teacher's whole MyClass state as JSON.
create table if not exists public.myclass_user_state (
  user_id uuid primary key references auth.users (id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Lock the table down: row level security on, and no public policies.
-- Only the server, using the Secret key (sb_secret_...) or the legacy
-- service_role key, can read/write it (both bypass RLS). The server
-- verifies each teacher's login token first and only ever touches
-- that teacher's own row. The Publishable/anon key gets nothing.
alter table public.myclass_user_state enable row level security;
