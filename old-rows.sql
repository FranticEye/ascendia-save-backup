-- Lets restore-all and pull read the old table (save_backups) together with the new files. Reads only.
-- NOT run yet (2026-12-27). Without it those two commands need --new-only; restore of one player works either way.
create or replace function public.backup_old_page(p_universe bigint, p_datastore text, p_after text, p_limit integer, p_at timestamptz)
returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('k', q.entry_key, 'u', q.user_id, 'v', q.revision_id, 't', q.captured_at, 'id', q.id)
                            order by q.entry_key collate "C"), '[]'::jsonb)
  from (select distinct on (entry_key collate "C") entry_key, user_id, revision_id, captured_at, id from save_backups
        where universe_id = p_universe and datastore = p_datastore and captured_at <= p_at and run_id not like 'pre-restore%'
          and entry_key collate "C" > p_after
        order by entry_key collate "C", captured_at desc limit p_limit) q $$;
revoke execute on function public.backup_old_page(bigint, text, text, integer, timestamptz) from public, anon, authenticated;
grant execute on function public.backup_old_page(bigint, text, text, integer, timestamptz) to service_role;
alter function public.backup_old_page(bigint, text, text, integer, timestamptz) set statement_timeout = '55s';
notify pgrst, 'reload schema';
