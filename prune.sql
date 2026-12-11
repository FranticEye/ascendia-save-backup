-- Keeps the free 500 MB Supabase plan from filling. The newest copy of every save is never removed.
-- Extra (older) copies are kept for less time as the database grows:
--   under 300 MB: every copy for 7 days, one a day to 30 days
--   300-400 MB:   every copy for 3 days, one a day to 14 days
--   over 400 MB:  every copy for 1 day,  one a day to 7 days
create or replace function public.prune_backups() returns integer
language plpgsql security definer set search_path = public as $$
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
    select id from ranked
    where rn_key > 1
      and (captured_at < now() - make_interval(days => daily_days)
           or (captured_at < now() - make_interval(days => all_days) and rn_day > 1))
  ), del as (
    delete from public.save_backups b using doomed d where b.id = d.id returning 1
  )
  select count(*)::integer into n from del;
  return n;
end $$;
revoke execute on function public.prune_backups() from public, anon, authenticated;
grant execute on function public.prune_backups() to service_role;
