#!/usr/bin/env node
// Ascendia save backup: copies Roblox data store entries to Supabase, restores them, forgets players.
// Node 20.12+ (uses fetch, zlib, process.loadEnvFile). No npm packages.
// Usage: see README.md, or `node backup.mjs help`.

import { gzipSync } from 'node:zlib';
import { existsSync, mkdirSync, writeFileSync, readdirSync, rmSync, readFileSync, createWriteStream } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, hashUser, isProfile, canonical, pool, idInKey, maskKey, maskText, gb } from './lib/util.mjs';
import { makeRoblox, playersOnline } from './lib/roblox.mjs';
import { makeSupabase } from './lib/supabase.mjs';
import { exportUniverse, prune, forget, copiesAt, copyOfUser, loadCopies, guardLevel, Writer } from './lib/engine.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENV_FILE = join(HERE, '.env');
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
const CONFIG = JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8'));
const LIVE_UNIVERSE = Number(CONFIG.universes.live);
const LOCAL = join(HERE, CONFIG.localCopyDir || 'local-copy');

// ---------- args ----------
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      out[k] = v;
    } else out._.push(a);
  }
  return out;
}
function universeArg(v, name = 'universe') {
  if (v === undefined || v === true) throw new Error(`--${name} is required (a universe id, or "testing" / "live")`);
  const n = CONFIG.universes[v] ?? Number(v);
  if (!Number.isFinite(Number(n)) || Number(n) <= 0) throw new Error(`--${name}: bad universe "${v}"`);
  return Number(n);
}
function need(name) {
  const v = process.env[name];
  if (!v || !v.trim()) throw new Error(`${name} is not set (fill it in .env, or as a GitHub secret)`);
  return v.trim();
}
const makeDb = () => makeSupabase(need('SUPABASE_URL'), need('SUPABASE_SECRET_KEY'));
const minutes = (v, dflt) => (Number(v) > 0 ? Number(v) : dflt) * 60e3;

// Roblox's read budget is shared by the whole game: 300 + 40 per player online, per minute.
// Take a small share of it so the backup keeps up at any size and the game's own saves are never squeezed.
function readRate(ccu) {
  return Math.max(CONFIG.readsPerMinute, Math.min(CONFIG.readsPerMinuteMax, Math.round((300 + 40 * ccu) * CONFIG.readShare)));
}

// ---------- export ----------
async function cmdExport(args) {
  const u = universeArg(args.universe);
  const ccu = await playersOnline(u);
  const rate = Number(args.rate) > 0 ? Math.min(Number(args.rate), CONFIG.readsPerMinuteMax) : readRate(ccu);
  log(`${ccu} players online, up to ${rate} reads/min (${(100 * rate / (300 + 40 * ccu)).toFixed(1)}% of the game's budget)`);
  const r = await exportUniverse({
    rbx: makeRoblox(need('ROBLOX_BACKUP_KEY'), CONFIG, { readsPerMinute: rate }), db: makeDb(), cfg: CONFIG, u,
    full: !!args.full, stores: args.store ? String(args.store).split(',') : CONFIG.dataStores,
    budgetMs: minutes(args.minutes, CONFIG.timeBudgetMinutes), firstCopyMs: minutes(args.minutes, CONFIG.firstCopyMinutes),
  });
  // 'interrupted' = stopped at its time limit with its place saved; 'partial' = a few entries are retried next run.
  // Both are normal. How old the last good run may get is watched separately (`check`).
  if (r.status === 'failed') process.exitCode = 1;
  else if (r.status !== 'ok' && process.env.CI) console.log(`::warning::backup of ${u} ended ${r.status}`);
}

// ---------- prune ----------
async function cmdPrune(args) {
  await prune({ db: makeDb(), cfg: CONFIG, budgetMs: minutes(args.minutes, 40), universe: args.universe ? universeArg(args.universe) : null });
}

// ---------- status ----------
async function cmdStatus() {
  const db = makeDb();
  console.log('Last runs:');
  for (const r of await db.lastRuns(10)) {
    const mins = r.finished_at ? `${Math.round((Date.parse(r.finished_at) - Date.parse(r.started_at)) / 60e3)} min` : '';
    console.log(`  ${r.run_id}  ${r.status.padEnd(11)} ${mins.padStart(7)}  read ${r.entries_seen}, saved ${r.entries_new}, errors ${r.errors}${r.note ? '  (' + r.note + ')' : ''}`);
  }
  const s = await db.usage(), g = guardLevel(CONFIG, s), sg = CONFIG.sizeGuard;
  console.log(`Copies: ${s.copies} in ${s.bundles} bundles (${gb(s.bundle_bytes)})${s.copies ? `, ${Math.round(s.bundle_bytes / s.copies)} bytes each` : ''}; ${await db.oldCount()} more in the old table`);
  console.log(`Storage: ${gb(s.storage_bytes)} (thins from ${sg.steps[1].storageGB} GB, stops at ${sg.stopStorageGB}, plan 100)`);
  console.log(`Database: ${gb(s.db_bytes)} (thins from ${sg.steps[1].databaseGB} GB, stops at ${sg.stopDatabaseGB}, plan 8); index ${gb(s.index_bytes)}${s.wal_bytes ? `, log ${gb(s.wal_bytes)}` : ''}`);
  console.log(`Downloaded this month by the tool: ${gb(s.down_bytes_month)} (plan 250). Keeping all copies ${g.allDays} days, daily to ${g.dailyDays}.${g.stop ? '  *** FULL: exports refuse to add more ***' : ''}`);
}

// ---------- check: is the last good backup recent enough? ----------
async function cmdCheck(args) {
  const db = makeDb();
  const hours = Number(args.hours) || CONFIG.alertHours || 12;
  let bad = 0;
  for (const name of String(args.universes || 'live').split(/[\s,]+/).filter(Boolean)) {
    const last = await db.lastGood(universeArg(name));
    const age = last ? (Date.now() - Date.parse(last)) / 3600e3 : Infinity;
    if (age > hours) bad++;
    console.log(`${age > hours ? 'LATE' : 'good'}: ${name}: last good backup ${last ? `started ${last.slice(0, 16)} UTC, ${age.toFixed(1)} h ago` : 'never'} (limit ${hours} h)`);
  }
  if (bad) process.exitCode = 1;
}

// ---------- local copy ----------
async function cmdPull(args) {
  const db = makeDb();
  const universes = args.universe ? [universeArg(args.universe)] : Object.values(CONFIG.universes).map(Number);
  const stores = args.store ? String(args.store).split(',') : CONFIG.dataStores;
  const limit = Number(args.limit) > 0 ? Number(args.limit) : Infinity;
  const at = new Date().toISOString();
  mkdirSync(LOCAL, { recursive: true });
  const index = createWriteStream(join(LOCAL, 'index.json'));
  index.write(`{"pulled_at":${JSON.stringify(at)},"entries":[`);
  let total = 0;
  const write = async (u, ds, batch) => {
    const got = await loadCopies(db, batch);
    const dir = join(LOCAL, String(u), ds);
    mkdirSync(dir, { recursive: true });
    for (const c of batch) {
      const e = got.get(c);
      if (!e) { console.error(`  ! ${ds}/${maskKey(c.k)}: bytes not found`); process.exitCode = 1; continue; }
      const file = encodeURIComponent(c.k) + '.json.gz';
      writeFileSync(join(dir, file), gzipSync(Buffer.from(JSON.stringify(e.value), 'utf8')));
      index.write(`${total++ ? ',' : ''}\n${JSON.stringify({ universe_id: u, datastore: ds, entry_key: c.k, user_id: c.u, revision_id: c.v, captured_at: c.t,
        users: e.users, attributes: e.attributes, file: join(String(u), ds, file) })}`);
    }
  };
  for (const u of universes) for (const ds of stores) {
    let batch = [], n = 0;
    for await (const c of copiesAt({ db, u, ds, at, newOnly: !!args['new-only'] })) {
      if (n >= limit) break;
      batch.push(c); n++;
      if (batch.length >= 1000) { await write(u, ds, batch); batch = []; if (n % 20000 === 0) log(`  ${ds}: ${n}`); }
    }
    if (batch.length) await write(u, ds, batch);
  }
  await new Promise((r) => index.end('\n]}\n', r));
  await db.reportDownloads();
  log(`pull: ${total} newest saves written to ${LOCAL}`);
}

// ---------- restore ----------
function restoreTarget(args, src) {
  const dst = args['to-universe'] ? universeArg(args['to-universe'], 'to-universe') : src;
  if (dst === LIVE_UNIVERSE && !args['allow-live']) {
    throw new Error('Refusing to write to the live game without --allow-live (and the owner\'s yes).');
  }
  return dst;
}

// --key-suffix writes to <key><suffix> instead of <key>: a scratch copy next to the real save, for tests.
function keySuffixArg(args) {
  const v = args['key-suffix'];
  if (v === undefined) return '';
  if (v === true || !/^_[A-Za-z0-9]{1,30}$/.test(String(v))) throw new Error('--key-suffix must look like _RestoreTest');
  return String(v);
}

// Restores a batch: 1. read what is there now, 2. store a pre-restore copy of all of it, 3. write and read back.
// Nothing is written before its pre-restore copy is safely stored.
export async function restoreBatch(rbx, db, copies, { dst, toStore, force, dryRun, keySuffix = '', workers = 8 }) {
  const saves = await loadCopies(db, copies);
  const out = [], plan = [];
  await pool(copies, workers, async (c) => {
    const key = c.k + keySuffix;
    try {
      const save = saves.get(c);
      if (!save) throw new Error('its bytes were not found in storage');
      const backup = save.value;
      const cur = await rbx.getEntry(dst, toStore, key);
      let value = backup;
      const exists = cur && cur.state !== 'DELETED';
      if (exists) {
        if (isProfile(cur.value) && cur.value.MetaData?.ActiveSession && !force) {
          out.push({ key, result: 'skipped: player is in a game (session lock). Kick them or wait, or use --force' });
          return;
        }
        if (isProfile(cur.value) && isProfile(backup)) value = { ...cur.value, Data: backup.Data };
      } else if (isProfile(backup)) {
        value = { ...backup, MetaData: { ...backup.MetaData } };
        delete value.MetaData.ActiveSession;
        delete value.MetaData.ForceLoadSession;
      }
      if (dryRun) { out.push({ key, result: `would write (${exists ? 'replace' : 'create'})` }); return; }
      plan.push({ key, save, backup, value, cur, exists });
    } catch (e) { out.push({ key, ok: false, result: maskText(e.message) }); }
  });
  if (plan.some((p) => p.exists)) {
    const w = new Writer(db, CONFIG, dst, { now: Date.now, runId: `pre-restore-${new Date().toISOString()}`, preRestore: true });
    const storeId = await db.storeId(dst, toStore);
    for (const p of plan) if (p.exists) await w.add({ ds: toStore, storeId, key: p.key, entry: p.cur });
    await w.flush();
  }
  await pool(plan, workers, async ({ key, save, backup, value, cur }) => {
    try {
      await rbx.putEntry(dst, toStore, key, { value, users: save.users || cur?.users, attributes: save.attributes ?? cur?.attributes, etag: cur?.etag });
      const after = await rbx.getEntry(dst, toStore, key);
      const want = isProfile(backup) ? backup.Data : backup;
      const got = isProfile(after?.value) ? after.value.Data : after?.value;
      const ok = canonical(want) === canonical(got);
      out.push({ key, result: ok ? 'restored and verified' : 'WRITTEN BUT DOES NOT MATCH', ok });
    } catch (e) { out.push({ key, ok: false, result: maskText(e.message) }); }
  });
  return out;
}

const whenArg = (args) => {
  if (!args.at) return new Date().toISOString();
  const t = new Date(args.at);
  if (Number.isNaN(t.getTime())) throw new Error('--at must be a time like 2026-12-10T08:00:00Z');
  return t.toISOString();
};

async function cmdRestore(args) {
  const src = universeArg(args.universe);
  const dst = restoreTarget(args, src);
  const ds = args.store || 'PlayerData';
  const toStore = args['to-store'] || ds;
  if (args.user === undefined || args.user === true) throw new Error('--user <userId> is required');
  const uid = Number(args.user);
  if (!Number.isInteger(uid) || uid <= 0) throw new Error('bad --user');
  const at = whenArg(args);
  const db = makeDb();
  const copy = await copyOfUser({ db, u: src, ds, uid, at });
  if (!copy) throw new Error(maskText(`No backup of user ${uid} in ${ds} (universe ${src}) at or before ${at}`));
  log(`backup found: ${maskKey(copy.k)}, captured ${copy.t}, revision ${copy.v}${copy.old ? ' (old table)' : ''}`);
  const rbx = makeRoblox(need('ROBLOX_RESTORE_KEY'), CONFIG);
  const [r] = await restoreBatch(rbx, db, [copy], { dst, toStore, force: !!args.force, dryRun: !!args['dry-run'], keySuffix: keySuffixArg(args) });
  log(`${maskKey(r.key)} -> universe ${dst} / ${toStore}: ${r.result}`);
  if (r.ok === false || r.result.startsWith('skipped')) process.exitCode = 1;
}

async function cmdRestoreAll(args) {
  const src = universeArg(args.universe);
  const dst = restoreTarget(args, src);
  if (String(args.confirm) !== String(dst)) {
    throw new Error(`restore-all overwrites every save in universe ${dst}. Repeat its id: --confirm ${dst}`);
  }
  const at = whenArg(args);
  const stores = args.store ? String(args.store).split(',') : CONFIG.dataStores;
  const db = makeDb();
  const rbx = makeRoblox(need('ROBLOX_RESTORE_KEY'), { ...CONFIG, writesPerMinute: Number(args['write-rate']) || CONFIG.writesPerMinute },
    { readsPerMinute: 2 * (Number(args['write-rate']) || CONFIG.readsPerMinute) });
  const forgotten = await db.forgottenHashes();
  const opts = { dst, force: !!args.force, dryRun: !!args['dry-run'], keySuffix: keySuffixArg(args) };
  const n = { total: 0, good: 0, skipped: 0, bad: 0, would: 0 };
  for (const ds of stores) {
    const toStore = args['to-store'] ? (stores.length === 1 ? args['to-store'] : `${ds}${args['to-store']}`) : ds;
    const after = args['after-key'] && stores.length === 1 ? String(args['after-key']) : '';
    let batch = [], count = 0;
    const work = async () => {
      if (!batch.length) return;
      const b = batch; batch = [];
      for (const r of await restoreBatch(rbx, db, b, { ...opts, toStore })) {
        n.total++;
        if (r.ok) n.good++;
        else if (r.ok === false) { n.bad++; console.error(`  ! ${maskKey(r.key)}: ${r.result}`); }
        else if (r.result.startsWith('skipped')) { n.skipped++; console.log(`  ${maskKey(r.key)}: ${r.result}`); }
        else n.would++;
      }
      count += b.length;
      if (count % 1000 < b.length) log(`  ${ds}: ${count} done, up to key ${maskKey(b.at(-1).k)}`);
    };
    for await (const c of copiesAt({ db, u: src, ds, at, newOnly: !!args['new-only'] })) {
      if (after && c.k <= after) continue;
      if (c.u && forgotten.has(hashUser(c.u))) { n.skipped++; continue; }
      batch.push(c);
      if (batch.length >= 100) await work();
    }
    await work();
    if (count) log(`${ds}: ${count} saves -> universe ${dst} / ${toStore}`);
  }
  await db.reportDownloads();
  log(`restore-all: ${n.total} saves, ${n.good} restored and verified, ${n.would} would be written, ${n.skipped} skipped, ${n.bad} failed`);
  if (n.bad) process.exitCode = 1;
}

// ---------- forget (right to erasure) ----------
async function cmdForget(args) {
  if (args.user === undefined || args.user === true) throw new Error('--user <userId> is required');
  const uids = String(args.user).split(',').map(Number);
  if (uids.some((n) => !Number.isInteger(n) || n <= 0)) throw new Error('bad --user');
  const r = await forget({ db: makeDb(), cfg: CONFIG, uids, waitMs: minutes(args.wait, 60) });
  let files = 0;
  const walk = (d) => { if (!existsSync(d)) return; for (const f of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, f.name);
    if (f.isDirectory()) walk(p); else if (uids.some((id) => idInKey(id).test(decodeURIComponent(f.name)))) { rmSync(p); files++; }
  } };
  walk(LOCAL);
  log(`forget: ${r.copies} copies removed (${r.bundles} bundles rewritten and the old files deleted), ${files} local files deleted. Future exports skip them. Old table: ${r.old} rows ${r.held.length ? 'KEPT, because oldRowsLocked is on in config.json: switch it off and run this again' : 'deleted'}.`);
  log('Also delete their save in the game\'s data stores (Roblox requires both).');
}

// ---------- verify: random stored copies against Roblox, same revision. Prints counts only. ----------
async function cmdVerify(args) {
  const u = universeArg(args.universe);
  const ds = args.store || 'PlayerData', want = Number(args.sample) || 50;
  const db = makeDb(), rbx = makeRoblox(need('ROBLOX_BACKUP_KEY'), CONFIG);
  const sid = await db.storeId(u, ds);
  // The backup key may read entries but not old revisions, so a copy can be compared only while Roblox still holds the
  // same revision. Saves that changed since are skipped and more are drawn until enough were compared.
  const n = { same: 0, different: 0, missing: 0, changed: 0, gone: 0 }, seen = new Set();
  for (let round = 0; round < 6 && n.same + n.different + n.missing < want; round++) {
    const picked = (await db.rpc('backup_sample', { p_store: sid, p_n: want })).filter((c) => !seen.has(c.k) && seen.add(c.k));
    const saves = await loadCopies(db, picked);
    await pool(picked, 6, async (c) => {
      if (n.same + n.different + n.missing >= want) return;
      const s = saves.get(c);
      if (!s) { n.missing++; return; }
      const e = await rbx.getEntry(u, ds, c.k);
      if (!e) { n.gone++; return; }
      if (e.revisionId !== c.v) { n.changed++; return; }
      if (canonical(e.value) === canonical(s.value) && canonical(e.users || []) === canonical(s.users || []) &&
          canonical(e.attributes || {}) === canonical(s.attributes || {})) n.same++; else n.different++;
    });
  }
  await db.reportDownloads();
  log(`verify ${ds}: ${n.same + n.different + n.missing} random copies compared: ${n.same} identical to Roblox at the same revision, ${n.different} different, ${n.missing} not readable from the bundles. Skipped: ${n.changed} changed since, ${n.gone} no longer in Roblox`);
  if (n.different || n.missing || !n.same) process.exitCode = 1;
}

// ---------- main ----------
const HELP = `Ascendia save backup
  node backup.mjs export   --universe testing|live|<id> [--store A,B] [--full] [--minutes 150] [--rate 6000]
  node backup.mjs prune    [--minutes 40]
  node backup.mjs status
  node backup.mjs check    [--universes "live"] [--hours 12]  fails when the last good backup is too old
  node backup.mjs verify   --universe <id> [--sample 50]      random copies against Roblox (reads only)
  node backup.mjs pull     [--universe <id>] [--store A,B] [--limit N]   newest save of everyone -> local-copy/
  node backup.mjs restore  --universe <src> --user <userId> [--store PlayerData] [--at 2026-12-10T12:00:00Z]
                           [--to-universe <dst>] [--to-store <name>] [--key-suffix _X] [--dry-run] [--force]
  node backup.mjs restore-all --universe <src> --to-universe <dst> --confirm <dst> [--store A,B] [--at ...]
                           [--to-store <suffix>] [--key-suffix _X] [--write-rate 60] [--after-key <key>] [--dry-run] [--force]
  node backup.mjs forget   --user <userId>[,<userId>]
Writes to the live universe also need --allow-live.`;

const args = parseArgs(process.argv.slice(2));
const cmds = { export: cmdExport, prune: cmdPrune, status: cmdStatus, check: cmdCheck, verify: cmdVerify, pull: cmdPull,
               restore: cmdRestore, 'restore-all': cmdRestoreAll, forget: cmdForget };
const cmd = cmds[args._[0]];
if (!cmd) { console.log(HELP); process.exit(args._[0] && args._[0] !== 'help' ? 1 : 0); }
cmd(args).catch((e) => { console.error('ERROR:', maskText(e.message)); process.exit(1); });
