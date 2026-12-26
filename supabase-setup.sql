-- MyClass permanent storage setup
-- Run this once in Supabase Dashboard > SQL Editor > New query > Run.

create table if not exists public.myclass_state (
  id integer primary key,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Lock the table down: row level security on, and no public policies.
-- Only the server, using the Secret key (sb_secret_...) or the legacy
-- service_role key, can read/write it (both bypass RLS).
-- The Publishable/anon key gets nothing.
alter table public.myclass_state enable row level security;
