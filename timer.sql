-- Do not run on the existing project yet: it restarts the timers, which the owner has not approved yet (2026-12-27).
-- The backup timer, inside Supabase (GitHub's own schedule skipped most runs on 2026-12-10/11).
-- pg_cron asks GitHub to start the backup workflow every 4 hours; a watchdog starts one if the
-- last good backup is over 5 hours old. The GitHub token (fine-grained: this repo, Actions read+write)
-- lives in Supabase Vault as 'github_dispatch_token'. Applied by setup-timer.cjs, or pasted into the SQL Editor once the token is
-- in Vault. Safe to re-run. To pause the timer: the first 'select cron.unschedule' line at the bottom, alone.

create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
create schema if not exists backup_ops;  -- not exposed through the API
revoke all on schema backup_ops from public, anon, authenticated;

create or replace function backup_ops.kick() returns bigint
language plpgsql security definer set search_path = public, extensions as $$
declare tok text; rid bigint;
begin
  select decrypted_secret into tok from vault.decrypted_secrets where name = 'github_dispatch_token';
  if tok is null then raise exception 'github_dispatch_token is missing from Vault'; end if;
  select net.http_post(
    url := 'https://api.github.com/repos/FranticEye/ascendia-save-backup/actions/workflows/backup.yml/dispatches',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || tok,
      'Accept', 'application/vnd.github+json',
      'X-GitHub-Api-Version', '2022-11-28',
      'User-Agent', 'ascendia-backup-timer',
      'Content-Type', 'application/json'),
    body := jsonb_build_object('ref', 'main')) into rid;
  return rid;
end $$;

-- Every universe that has ever been copied must have a good run less than 5 hours old. Nothing is started while a
-- backup holds the lock or began less than 45 minutes ago.
create or replace function backup_ops.watchdog() returns text
language plpgsql security definer set search_path = public, extensions as $$
declare late boolean; busy boolean;
begin
  select exists (select 1 from public.backup_state s where not exists (
      select 1 from public.backup_runs r where r.universe_id = s.universe_id and r.status in ('ok', 'partial')
        and r.started_at > now() - interval '5 hours')) into late;
  select exists (select 1 from public.backup_lock where expires_at > now())
      or exists (select 1 from public.backup_runs where started_at > now() - interval '45 minutes') into busy;
  if late and not busy then
    perform backup_ops.kick();
    return 'kicked';
  end if;
  return case when late then 'late, but one is running' else 'fine' end;
end $$;

revoke all on function backup_ops.kick() from public, anon, authenticated;
revoke all on function backup_ops.watchdog() from public, anon, authenticated;

select cron.unschedule(jobname) from cron.job where jobname in ('ascendia-backup', 'ascendia-backup-watchdog');
select cron.schedule('ascendia-backup', '17 */4 * * *', 'select backup_ops.kick()');
select cron.schedule('ascendia-backup-watchdog', '47 * * * *', 'select backup_ops.watchdog()');
