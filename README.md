# Ascendia save backup

Copies every player's save (and the guild, mail, trade and admin stores) out of Roblox into a Supabase
Postgres database every 4 hours. If the game is lost or a save is wiped, it can be written back:
one player, or everyone into a new game.

- **Where the copies live:** Supabase project "Ascendia Online" (`lifgctuswbnxdutwgldz`), table `save_backups`.
  Each row is one save at one revision, gzipped. A save is only stored again when it changed.
- **Who runs it:** GitHub Actions, `.github/workflows/backup.yml`, on GitHub's servers, even with the PC off.
  **The timer is in Supabase** (`timer.sql`): pg_cron starts the workflow every 4 hours (:17 past, UTC), and a watchdog
  starts one at :47 if the last good backup is over 5 hours old. GitHub's own schedule skipped most runs, so it is only a
  third fallback. The timer uses a fine-grained GitHub token (this repo only, Actions read+write) kept in Supabase Vault as
  `github_dispatch_token`. **When GitHub emails that the token expires:** make a new one the same way, put it in `.env` as
  `GITHUB_DISPATCH_TOKEN`, run `npm i pg` here once, then `node setup-timer.cjs --test` (it should say "GitHub answered 204").
  GitHub emails the account owner if a run fails.
- **What it reads:** the data stores listed in `config.json`, via the Roblox Open Cloud API.
  It never touches the game code. Reads are capped at 150 per minute, because Open Cloud shares the game's data store budget.
- **Only what changed:** the game writes a list of changed saves to the data store `BackupChanges_v1`
  (ServerStorage.Services.BackupMarks: online players every 5 min and on leave, market listings, trades, mail).
  Each run reads only those keys, plus 1/84 of all saves as a slow safety sweep, plus once a day (the 00:17 UTC run)
  a list of every key to catch new ones. That keeps a live run to a few minutes, well inside GitHub's free 2,000 min/month.
- **First copy:** a universe's first copy reads everything (live: ~24k entries, ~2.5 h). Start it from GitHub:
  Actions > Ascendia save backup > Run workflow, `first_copy` = `live`. It resumes where an earlier attempt stopped.
- **Thinning (`prune.sql`, size-aware for the free 500 MB plan):** under 300 MB every copy is kept 7 days, then one a day to 30 days; at 300-400 MB, 3 days then daily to 14; over 400 MB, 1 day then daily to 7. The newest copy of every save is always kept. If it still nears 500 MB, upgrade Supabase or cut history further.
- **Cost:** $0. A save is about 31 KB as JSON and about 5 KB gzipped. Supabase's free tier gives 500 MB.
  A free project pauses after 7 days with no activity; the 4-hourly runs prevent that.

## Secrets

All secrets are in `.env`, which stays on the PC and is never committed, and in GitHub's encrypted repo secrets.

| Name | What | Where |
|---|---|---|
| `ROBLOX_BACKUP_KEY` | Open Cloud key: Data Stores list + read | `.env` and GitHub secret |
| `ROBLOX_RESTORE_KEY` | Open Cloud key: list + read + create + update | `.env` only, never GitHub |
| `SUPABASE_URL` | `https://lifgctuswbnxdutwgldz.supabase.co` | `.env` and GitHub secret |
| `SUPABASE_SECRET_KEY` | Supabase secret key (`sb_secret_...`) | `.env` and GitHub secret |

The keys were made at create.roblox.com/dashboard/credentials. To back up the **live** game too:
1. Add the live experience to the backup key.
2. On GitHub, set the repo variable `BACKUP_UNIVERSES` to `testing live`
   (Settings > Secrets and variables > Actions > Variables).

## Commands

Run these in this folder; Node 20.12 or newer. `testing` and `live` stand for the universe ids in `config.json`.

```powershell
node backup.mjs export --universe testing      # one backup now
node backup.mjs status                         # last 10 runs, how many copies are stored
node backup.mjs pull                           # newest save of everyone -> local-copy\ (gzipped JSON files)
node backup.mjs prune                          # thin old copies (the schedule does this)
```

A manual backup can also be started from GitHub: Actions > Ascendia save backup > Run workflow.

## If the game is gone (no Claude needed)

The copies live only outside Roblox: in Supabase (the database) and, after `pull`, on this PC. Roblox losing the game,
the account or the data stores does not touch them. To get everyone back:

1. Install Node (nodejs.org, LTS) and Git. Clone `FranticEye/ascendia-save-backup` from GitHub.
2. Make `.env` from `.env.example`: `SUPABASE_URL` and `SUPABASE_SECRET_KEY` (Supabase > Project Settings > API keys),
   and `ROBLOX_RESTORE_KEY` made on the new game as in "Restore everyone" below.
3. `node backup.mjs pull` first, so you also hold a local copy.
4. Follow "Restore everyone" below (dry run, then the real run).

## Restore one player

The player must be **offline**. The tool refuses if their save is session-locked, unless you pass `--force`.

```powershell
# Dry run first: shows what it would write
node backup.mjs restore --universe live --user 123456 --dry-run --allow-live
# Newest backup
node backup.mjs restore --universe live --user 123456 --allow-live
# As it was at a time (UTC)
node backup.mjs restore --universe live --user 123456 --at 2026-12-10T08:00:00Z --allow-live
```

What it does:
- Before writing, it saves the player's current save as a `pre-restore-...` row, so a restore can itself be undone.
- For ProfileStore saves it replaces only `.Data`; the session and metadata stay as they are.
- It then reads the save back and checks it matches the backup ("restored and verified").
- `--allow-live` is required for any write to the live universe, and the restore key needs the live experience added first.
- Use `--store <Name>` for a store other than `PlayerData`.

## Restore everyone (game lost or republished)

Saves are keyed by user id (`Player_$<userId>`), which is the same in every game. So a new game can take everyone's save as-is.

1. Make a restore key on the **new** experience with: List entry keys, Read entry, Create entry, Update entry, and **Create data store**.
   A new game has no data stores yet, so the restore must be allowed to create them. Put the key in `.env` as `ROBLOX_RESTORE_KEY`.
2. Dry run:
   ```powershell
   node backup.mjs restore-all --universe live --to-universe <newId> --confirm <newId> --dry-run
   ```
3. Run it again without `--dry-run`. Add `--at <time>` to restore an earlier point, or `--store PlayerData` for one store only.

Things a backup can't bring back: game pass ownership in a new game (pass ids change), and any progress after the last 4-hourly copy.

## Right to erasure (Roblox "Right to be forgotten" requests)

```powershell
node backup.mjs forget --user 123456
```

This deletes every backup row and local file for that user, and future exports skip them. They are stored only as a hash.
Their save in the game's own data stores must be deleted too.

Three ways to trigger it, all with the same result:
- **Automatic from the game:** call `require(ServerStorage.Services.BackupMarks).RequestErase(userId)` on the server
  (for example from the in-game wipe). The next 4-hourly run deletes that player from every backup copy.
- **GitHub:** Actions > Ascendia save backup > Run workflow, enter the id in `forget_user`.
  Or from a terminal: `gh workflow run backup.yml -R FranticEye/ascendia-save-backup -f forget_user=123456`.
- **This PC:** `node backup.mjs forget --user 123456`.

## Tested (2026-12-10, Testing universe 10779725210)

- Export: 37 entries across 9 stores, 0 errors. A second run saved 0, because nothing had changed.
- Local copy: pull wrote 37 files, about 190 KB. Prune ran.
- Restore (create path): 1 player plus `restore-all` of PlayerData and Mailbox_v1. Written to scratch keys `<key>_RestoreTest` next to the real saves, so no real save was touched. 28 of 28 were read back and matched the backup.
- Restore (update path, over an existing save): the same 28 overwritten; a pre-restore copy was kept for each and all 28 verified.
- GitHub Actions: the first run (repo FranticEye/ascendia-save-backup, private) read 37 entries with 0 errors, then pruned.

The 28 `_RestoreTest` scratch keys remain in the Testing stores. The restore key has no delete permission, and the game never loads these keys.

- Changed-only export (Testing, 2026-12-10): BackupMarks wrote 3 player marks and one erase request; the next run read
  exactly those 3 saves (13 reads in all) and carried out the erase.

To test without touching real saves, use `--key-suffix _RestoreTest`. Backups skip these keys (`config.json` skipKeyPatterns).
