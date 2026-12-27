# Ascendia save backup

Copies every player's save (and the guild, mail, trade and admin stores) out of Roblox into Supabase. If the game is lost
or a save is wiped, it can be written back: one player, or everyone into a new game.

> **PAUSED since 2026-12-27.** Scheduled runs start, print "paused" and do nothing. Only runs with an input work.
> See "Taking it off pause" below.

- **Where the copies live:** Supabase project "Ascendia Online" (`lifgctuswbnxdutwgldz`), private Storage bucket
  `save-bundles`: files of up to about 4 MB that each hold many gzipped saves. The database holds only a slim index
  (`save_copies`, `save_bundles`): which save, which revision, when, and where in which file.
- **The old table:** copies made before 2026-12-27 are still in `save_backups`. `restore` reads both by itself.
  `oldRowsLocked` in `config.json` means nothing here deletes those rows, not even an erase request; erase requests are
  remembered and finished once it is switched off.
- **Who runs it:** GitHub Actions, `.github/workflows/backup.yml`, even with the PC off. The timer is pg_cron in Supabase,
  which starts the workflow with a fine-grained GitHub token (this repo only, Actions read+write) kept in Supabase Vault as
  `github_dispatch_token`. GitHub's own schedule skips many runs and is only a fallback. **When GitHub emails that the token
  expires:** make a new one the same way, put it in `.env` as `GITHUB_DISPATCH_TOKEN`, run `npm i pg` here once, then
  `node setup-timer.cjs --test` (it should say "GitHub answered 204").
- **Only what changed:** the game writes a list of changed saves to `BackupChanges_v1` (ServerStorage.Services.BackupMarks).
  A normal run reads those, plus a slow safety sweep, plus a walk over all keys to catch new ones. The game keeps the list
  for 168 hours, so after a longer gap the next run reads everything again by itself.
- **First copy:** reads every save. It stops itself after 295 minutes with its place saved; start it again to go on.
  Actions > Ascendia save backup > Run workflow, `first_copy` = `live`.
- **Read rate:** 2% of the game's data store budget (300 + 40 per player online, per minute), at least 200 and at most
  7,500 a minute. It slows down when Roblox answers "too many requests".
- **Thinning:** every copy for 7 days, then the last one of each day to 30 days. The newest copy of every save always stays.
- **Size guard:** from 70 GB of files or a 5.5 GB database it thins earlier by itself, never the newest copies. At 92 GB or
  7 GB it stops adding and the run fails. The plan holds 100 GB of files; the database disk is 8 GB.
- **What fills first:** the database, not the files. Each stored copy costs about 255 bytes of index, and the newest copy of
  every save is kept for good, so it grows with every new player. Watch the database line in `status`.
- **Cost:** Supabase Pro, $25 a month, with the **spend cap on**: going past a limit stops things instead of charging.
  Keep the cap on. The tool also limits its own downloads to 120 GB a month (the plan includes 250).

## When it stops

`node backup.mjs status` shows the last runs and sizes. `node backup.mjs check` fails when the last good backup is over
12 hours old. A failed GitHub run is mailed by GitHub according to the account's notification settings.

| What you see | What to do |
|---|---|
| "another backup, prune or forget is running" | Wait. A killed run frees its lock after 10 minutes. |
| The size guard stopped it | Look at the sizes in `status`; keep fewer days in `config.json`, then `prune`. |
| Supabase does not answer, or is read-only | Usually a full disk. Check the project's database page. |
| Runs never start | Check the token's expiry (above), then pg_cron's history. |

## Taking it off pause

This needs the owner's yes, because it changes the old clean-up and the timers in the database:

1. In the database: make the old `prune_backups()` harmless and replace the timers. The statements are in `schema.sql` and
   `timer.sql`. Until then no old workflow version may run: its clean-up deletes old copies by age.
2. In `backup.yml`: replace the paused gate. Scheduled runs skip when
   `node backup.mjs check --universes "$UNIVERSES" --hours 3.5` passes; every other run goes ahead.
3. Move `paused/check.yml` to `.github/workflows/`. It fails when the last good backup is over 12 hours old.

`old-rows.sql` (read only) is also waiting. Without it `pull` and `restore-all` work only with `--new-only`.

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
node backup.mjs check                          # fails when the last good backup is over 12 h old
node backup.mjs verify --universe live --sample 50   # random copies against Roblox, counts only
```

A manual backup can also be started from GitHub (not while paused): Actions > Ascendia save backup > Run workflow.

## If the game is gone (no Claude needed)

The copies live only outside Roblox: in Supabase (files and their index) and, after `pull`, on this PC. Roblox losing the game,
the account or the data stores does not touch them. To get everyone back:

1. Install Node (nodejs.org, LTS) and Git. Clone `FranticEye/ascendia-save-backup` from GitHub.
2. Make `.env` from `.env.example`: `SUPABASE_URL` and `SUPABASE_SECRET_KEY` (Supabase > Project Settings > API keys),
   and `ROBLOX_RESTORE_KEY` made on the new game as in "Restore everyone" below.
3. `node backup.mjs pull` first (add `--new-only` if it asks for `old-rows.sql`), so you also hold a local copy.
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
- Before writing, it saves the player's current save as a safety copy (kept 30 days), so a restore can itself be undone.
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

This rewrites every file that holds the user without their saves, deletes the old files, the index rows and any local
file, and future exports skip them. Rows in the old table stay while `oldRowsLocked` is on: switch it off and run it again. They are stored only as a hash.
Their save in the game's own data stores must be deleted too.

Three ways to trigger it, all with the same result:
- **Automatic from the game:** call `require(ServerStorage.Services.BackupMarks).RequestErase(userId)` on the server
  (for example from the in-game wipe). The next 4-hourly run deletes that player from every backup copy.
- **GitHub:** Actions > Ascendia save backup > Run workflow, enter the id in `forget_user`.
  Or from a terminal: `gh workflow run backup.yml -R FranticEye/ascendia-save-backup -f forget_user=123456`.
- **This PC:** `node backup.mjs forget --user 123456`.

## Tests

```powershell
node test/offline.mjs     # the whole suite against fakes, no network
node test/real-db.mjs     # the same suite on the real database and bucket, with made-up ids (about 20 min, holds the lock)
```

To test a restore without touching real saves, use `--key-suffix _RestoreTest`. Backups skip these keys (`config.json`
skipKeyPatterns). The restore key cannot delete, so these scratch keys stay in the Testing stores; the game never loads them.

2026-12-27, Testing universe: 214 saves exported with 0 errors; 30 copies compared with Roblox, all identical; one player
restored twice (new and over an existing save) and 44 Mailbox saves with `restore-all`, all verified; `prune` ran with
nothing to thin; `forget` with a made-up id. Restoring from the old table was a dry run only.

2026-12-27, live (reads only): the first copy finished over two runs (295 + 43 minutes) with 0 read errors. Random, largest and
newest copies were compared with Roblox: every one still at the same revision was identical. One live-format save was
restored to a scratch key in the Testing universe: every field matched except the session lock, which a restore removes.
Not tested yet: a normal 4-hourly live run, and thinning with real old copies.
