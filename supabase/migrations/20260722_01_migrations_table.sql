-- The migration record — one row per migration.
--
-- The chain stays the source of truth about the money. This table is the
-- index: it keeps the signed terms (so anybody can submit them later) and it
-- makes the migrations listable, which the chain cannot do (the RPC caps
-- eth_getLogs at ten blocks on the free tier).
--
-- The id is the migration id — keccak256(abi.encode(oldToken, attempt)) —
-- which is also the CREATE2 salt of the vault.

create table if not exists public.migrations (
  id                  text primary key,
  old_token           text        not null,
  attempt             integer     not null default 0,
  vault               text        not null,
  creator             text        not null,
  status              text        not null default 'signed',
  tax_bps             integer     not null,
  fee_slot_admin      text,
  min_supply_bps      integer     not null,
  collection_deadline timestamptz not null,
  migration_terms     jsonb,
  launch_terms        jsonb,
  metadata            jsonb,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index if not exists migrations_created_at_idx on public.migrations (created_at desc);
create index if not exists migrations_creator_idx on public.migrations (creator);

-- Only the service role writes (it is our API, which verifies the creator's
-- signature before it writes). Everybody may read: a migration is public.
alter table public.migrations enable row level security;

drop policy if exists "migrations are public" on public.migrations;
create policy "migrations are public" on public.migrations
  for select to anon, authenticated using (true);

-- keep updated_at honest
create or replace function public.touch_migration_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists migrations_touch_updated_at on public.migrations;
create trigger migrations_touch_updated_at
  before update on public.migrations
  for each row execute function public.touch_migration_updated_at();
