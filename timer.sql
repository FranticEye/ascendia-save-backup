-- The backup timer, inside Supabase (GitHub's own schedule skipped most runs on 2026-12-10/11).
-- pg_cron asks GitHub to start the backup workflow every 4 hours; a watchdog starts one if the
-- last good backup is over 5 hours old. The GitHub token (fine-grained: this repo, Actions read+write)
-- lives in Supabase Vault as 'github_dispatch_token'. Applied by setup-timer.cjs; safe to re-run.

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

create or replace function backup_ops.watchdog() returns text
language plpgsql security definer set search_path = public, extensions as $$
declare last_ok timestamptz; last_any timestamptz;
begin
  select max(started_at) into last_ok from public.backup_runs where status in ('ok', 'partial');
  select max(started_at) into last_any from public.backup_runs;
  if (last_ok is null or last_ok < now() - interval '5 hours')
     and (last_any is null or last_any < now() - interval '45 minutes') then
    perform backup_ops.kick();
    return 'kicked';
  end if;
  return 'fine';
end $$;

revoke all on function backup_ops.kick() from public, anon, authenticated;
revoke all on function backup_ops.watchdog() from public, anon, authenticated;

select cron.unschedule(jobname) from cron.job where jobname in ('ascendia-backup', 'ascendia-backup-watchdog');
select cron.schedule('ascendia-backup', '17 */4 * * *', 'select backup_ops.kick()');
select cron.schedule('ascendia-backup-watchdog', '47 * * * *', 'select backup_ops.watchdog()');
