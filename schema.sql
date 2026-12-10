-- Ascendia save backups: run this once in Supabase (SQL Editor > New query > paste > Run).
-- Safe to run again: everything is "if not exists" / "or replace".

create table if not exists public.save_backups (
  id             bigserial primary key,
  universe_id    bigint      not null,
  datastore      text        not null,
  scope          text        not null default 'global',
  entry_key      text        not null,
  user_id        bigint,                       -- from the entry's users list or the key (Player_$<id>)
  revision_id    text        not null,
  revision_time  timestamptz,
  captured_at    timestamptz not null default now(),
  run_id         text        not null,         -- export run id, or 'pre-restore-...'
  size_bytes     integer,                      -- size of the entry's value as JSON
  users          jsonb,                        -- the entry's users list
  attributes     jsonb,                        -- the entry's metadata attributes
  data_gz        text        not null,         -- base64 of gzip(JSON of the value)
  unique (universe_id, datastore, scope, entry_key, revision_id)
);

create index if not exists save_backups_key_time on public.save_backups (universe_id, datastore, scope, entry_key, captured_at desc);
create index if not exists save_backups_user on public.save_backups (user_id);

create table if not exists public.backup_runs (
  run_id       text primary key,
  universe_id  bigint not null,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  status       text not null default 'running',  -- running / ok / partial / failed
  stores       integer default 0,
  entries_seen integer default 0,
  entries_new  integer default 0,
  errors       integer default 0,
  note         text
);

-- Players who asked Roblox to erase their data: stored only as a SHA-256 hash of the user id,
-- so the export skips them if their save still exists in a data store.
create table if not exists public.forgotten_users (
  user_hash    text primary key,
  forgotten_at timestamptz not null default now()
);

-- Newest backup of every entry (what a full restore uses).
create or replace view public.latest_backups as
  select distinct on (universe_id, datastore, scope, entry_key) *
  from public.save_backups
  order by universe_id, datastore, scope, entry_key, captured_at desc;

-- Just the newest revision id per entry, so an export can skip unchanged saves cheaply.
create or replace view public.latest_revisions as
  select distinct on (universe_id, datastore, scope, entry_key)
         universe_id, datastore, scope, entry_key, revision_id
  from public.save_backups
  order by universe_id, datastore, scope, entry_key, captured_at desc;

-- The newest backup of every entry in one data store as it stood at a time (for restores).
-- Pre-restore copies are left out: they are the state a restore replaced.
create or replace function public.backups_as_of(p_universe bigint, p_datastore text, p_at timestamptz default now())
returns setof public.save_backups
language sql stable security invoker set search_path = public as $$
  select distinct on (entry_key) * from public.save_backups
  where universe_id = p_universe and datastore = p_datastore and captured_at <= p_at
    and run_id not like 'pre-restore%'
  order by entry_key, captured_at desc
$$;

-- Thinning: keep every copy for 7 days, the newest copy of each day for 30 days,
-- and always the newest copy of every entry. Pre-restore copies are kept 30 days.
create or replace function public.prune_backups() returns integer
language sql security definer set search_path = public as $$
  with ranked as (
    select id, captured_at,
      row_number() over (partition by universe_id, datastore, scope, entry_key order by captured_at desc) as rn_key,
      row_number() over (partition by universe_id, datastore, scope, entry_key, (captured_at at time zone 'utc')::date
                         order by captured_at desc) as rn_day
    from public.save_backups
  ), doomed as (
    select id from ranked
    where rn_key > 1
      and (captured_at < now() - interval '30 days'
           or (captured_at < now() - interval '7 days' and rn_day > 1))
  ), del as (
    delete from public.save_backups b using doomed d where b.id = d.id returning 1
  )
  select count(*)::integer from del;
$$;

-- Lock it down: only the secret (service role) key can read or write. The public anon key sees nothing.
alter table public.save_backups    enable row level security;
alter table public.backup_runs     enable row level security;
alter table public.forgotten_users enable row level security;
alter view public.latest_backups   set (security_invoker = true);
alter view public.latest_revisions set (security_invoker = true);
revoke all on public.save_backups, public.backup_runs, public.forgotten_users,
              public.latest_backups, public.latest_revisions from anon, authenticated;
grant select, insert, update, delete on public.save_backups, public.backup_runs, public.forgotten_users to service_role;
grant select on public.latest_backups, public.latest_revisions to service_role;
grant usage, select on sequence public.save_backups_id_seq to service_role;
revoke execute on function public.prune_backups() from public, anon, authenticated;
grant execute on function public.prune_backups() to service_role;
revoke execute on function public.backups_as_of(bigint, text, timestamptz) from public, anon, authenticated;
grant execute on function public.backups_as_of(bigint, text, timestamptz) to service_role;
