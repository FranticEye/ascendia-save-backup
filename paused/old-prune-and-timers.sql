-- What was in the database until 2026-12-28, kept for reference only. DO NOT RUN: this prune_backups() deletes old copies by age.
create or replace function public.prune_backups() returns integer
language plpgsql security definer set search_path to 'public' as $function$
declare mb bigint := pg_database_size(current_database()) / 1048576;
 all_days int; daily_days int; n integer;
begin
 if mb < 300 then all_days := 7; daily_days := 30;
 elsif mb < 400 then all_days := 3; daily_days := 14;
 else all_days := 1; daily_days := 7; end if;
 with ranked as (
  select id, captured_at,
   row_number() over (partition by universe_id, datastore, scope, entry_key order by captured_at desc) as rn_key,
   row_number() over (partition by universe_id, datastore, scope, entry_key, (captured_at at time zone 'utc')::date
                      order by captured_at desc) as rn_day
  from public.save_backups
 ), doomed as (
  select id from ranked where rn_key > 1
   and (captured_at < now() - make_interval(days => daily_days)
        or (captured_at < now() - make_interval(days => all_days) and rn_day > 1))
 ), del as (delete from public.save_backups b using doomed d where b.id = d.id returning 1)
 select count(*)::integer into n from del;
 return n;
end $function$;

create or replace function backup_ops.watchdog() returns text
language plpgsql security definer set search_path to 'public', 'extensions' as $function$
declare last_ok timestamptz; last_any timestamptz;
begin
 select max(started_at) into last_ok from public.backup_runs where status in ('ok', 'partial');
 select max(started_at) into last_any from public.backup_runs;
 if (last_ok is null or last_ok < now() - interval '5 hours')
  and (last_any is null or last_any < now() - interval '45 minutes') then
  perform backup_ops.kick(); return 'kicked';
 end if;
 return 'fine';
end $function$;

-- Timers: ascendia-backup '17 */4 * * *' select backup_ops.kick(); ascendia-backup-watchdog '47 * * * *' select backup_ops.watchdog()
