#!/usr/bin/env node
// Ascendia save backup: copies Roblox data store entries to Supabase, restores them, forgets players.
// Node 20.12+ (uses fetch, zlib, process.loadEnvFile). No npm packages.
// Usage: see README.md, or `node backup.mjs help`.

import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, readdirSync, rmSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENV_FILE = join(HERE, '.env');
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
const CONFIG = JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8'));
const LIVE_UNIVERSE = Number(CONFIG.universes.live);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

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

// ---------- rate limiter ----------
class Limiter {
  constructor(perMinute) { this.gap = 60000 / perMinute; this.next = 0; }
  async wait() {
    const now = Date.now();
    const t = Math.max(now, this.next);
    this.next = t + this.gap;
    if (t > now) await sleep(t - now);
  }
}

// ---------- Roblox Open Cloud (data stores v2) ----------
function makeRoblox(apiKey, { readsPerMinute } = {}) {
  const reads = new Limiter(readsPerMinute || CONFIG.readsPerMinute || 150);
  const writes = new Limiter(CONFIG.writesPerMinute || 60);
  const lists = new Limiter(CONFIG.listsPerMinute || 200);
  const base = 'https://apis.roblox.com/cloud/v2';
  const enc = encodeURIComponent;
  const storePath = (u, ds, scope) =>
    `/universes/${u}/data-stores/${enc(ds)}` + (scope && scope !== 'global' ? `/scopes/${enc(scope)}` : '');
  const entryId = (key) => enc(key) + (key.includes('@') ? '@latest' : '');

  async function call(method, path, { body, limiter, allow404 = false } = {}) {
    let lastErr;
    for (let attempt = 0; attempt < 7; attempt++) {
      await limiter.wait();
      let res;
      try {
        res = await fetch(base + path, {
          method,
          headers: { 'x-api-key': apiKey, ...(body ? { 'content-type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (e) { lastErr = e; await sleep(2000 * 2 ** attempt); continue; }
      if (res.status === 429 || res.status >= 500) {
        const ra = Number(res.headers.get('retry-after')) || 0;
        lastErr = new Error(`Roblox ${method} -> ${res.status}`);
        await sleep(Math.max(ra * 1000, 2000 * 2 ** attempt));
        continue;
      }
      const text = await res.text();
      if (res.status === 404 && allow404) return null;
      if (!res.ok) {
        const err = new Error(`Roblox ${method} ${decodeURIComponent(path)} -> ${res.status}: ${text.slice(0, 300)}`);
        err.status = res.status;
        throw err;
      }
      return text ? JSON.parse(text) : null;
    }
    throw lastErr || new Error('Roblox request failed');
  }

  return {
    async listKeys(u, ds, scope = 'global') {
      const keys = [];
      let token = '';
      do {
        const q = `?maxPageSize=256${token ? `&pageToken=${enc(token)}` : ''}`;
        const r = await call('GET', `${storePath(u, ds, scope)}/entries${q}`, { limiter: lists, allow404: true });
        if (!r) return null; // store doesn't exist
        // The unscoped list returns ids as "<scope>/<key>" (e.g. "global/Player_$1"): keep the key.
        for (const e of r.dataStoreEntries || []) {
          const id = String(e.id);
          const slash = id.indexOf('/');
          keys.push(scope === 'global' && slash >= 0 && id.slice(0, slash) === 'global' ? id.slice(slash + 1) : id);
        }
        token = r.nextPageToken || '';
      } while (token);
      return keys;
    },
    getEntry(u, ds, key, scope = 'global') {
      return call('GET', `${storePath(u, ds, scope)}/entries/${entryId(key)}`, { limiter: reads, allow404: true });
    },
    putEntry(u, ds, key, { value, users, attributes, etag }, scope = 'global') {
      const body = { value };
      if (users && users.length) body.users = users;
      if (attributes && Object.keys(attributes).length) body.attributes = attributes;
      // A missing entry is created (objects:create); an existing one is replaced only if its etag still
      // matches (objects:update), so a save written in between is never overwritten.
      if (!etag) return call('POST', `${storePath(u, ds, scope)}/entries?id=${enc(key)}`, { body, limiter: writes });
      body.etag = etag;
      return call('PATCH', `${storePath(u, ds, scope)}/entries/${entryId(key)}`, { body, limiter: writes });
    },
  };
}

// ---------- Supabase (PostgREST) ----------
function makeSupa() {
  const url = need('SUPABASE_URL').replace(/\/+$/, '').replace(/\/rest\/v1$/, '') + '/rest/v1';
  const key = need('SUPABASE_SECRET_KEY');
  const auth = key.startsWith('sb_') ? { apikey: key } : { apikey: key, authorization: `Bearer ${key}` };

  async function call(method, path, { body, prefer, headers = {} } = {}) {
    for (let attempt = 0; attempt < 5; attempt++) {
      let res;
      try {
        res = await fetch(url + path, {
          method,
          headers: { ...auth, 'content-type': 'application/json', ...(prefer ? { prefer } : {}), ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch (e) { if (attempt === 4) throw e; await sleep(1500 * 2 ** attempt); continue; }
      if (res.status >= 500 || res.status === 429) { await sleep(1500 * 2 ** attempt); continue; }
      const text = await res.text();
      if (!res.ok) throw new Error(`Supabase ${method} ${path.split('?')[0]} -> ${res.status}: ${text.slice(0, 300)}`);
      return { data: text ? JSON.parse(text) : null, headers: res.headers };
    }
    throw new Error(`Supabase ${method} ${path.split('?')[0]} kept failing`);
  }

  async function selectAll(path, pageSize = 500) {
    const rows = [];
    for (let offset = 0; ; offset += pageSize) {
      const sep = path.includes('?') ? '&' : '?';
      const { data } = await call('GET', `${path}${sep}limit=${pageSize}&offset=${offset}`);
      rows.push(...data);
      if (data.length < pageSize) return rows;
    }
  }

  return {
    call,
    selectAll,
    async insertBackups(rows) {
      if (!rows.length) return;
      await call('POST', '/save_backups?on_conflict=universe_id,datastore,scope,entry_key,revision_id', {
        body: rows, prefer: 'resolution=ignore-duplicates,return=minimal',
      });
    },
    async latestRevisions(u, ds) {
      const rows = await selectAll(
        `/latest_revisions?select=entry_key,revision_id&universe_id=eq.${u}&datastore=eq.${encodeURIComponent(ds)}&scope=eq.global&order=entry_key`);
      return new Map(rows.map((r) => [r.entry_key, r.revision_id]));
    },
    async forgottenHashes() {
      const rows = await selectAll('/forgotten_users?select=user_hash&order=user_hash');
      return new Set(rows.map((r) => r.user_hash));
    },
  };
}

// ---------- helpers ----------
const hashUser = (id) => createHash('sha256').update(`ascendia-user:${id}`).digest('hex');
const packValue = (v) => gzipSync(Buffer.from(JSON.stringify(v), 'utf8')).toString('base64');
const unpackValue = (b64) => JSON.parse(gunzipSync(Buffer.from(b64, 'base64')).toString('utf8'));
const isProfile = (v) => v && typeof v === 'object' && 'Data' in v && 'MetaData' in v;

function userIdOf(key, entry) {
  for (const u of entry?.users || []) {
    const m = String(u).match(/(\d+)\s*$/);
    if (m) return Number(m[1]);
  }
  const m = key.match(/^Player_\$?(\d+)/);
  return m ? Number(m[1]) : null;
}

function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

// Players online in the universe right now (public games API). 0 if it can't be read: the backup then
// runs at its base rate, which is always inside Roblox's budget.
async function playersOnline(u) {
  try {
    const res = await fetch(`https://games.roblox.com/v1/games?universeIds=${u}`, { signal: AbortSignal.timeout(10000) });
    const n = Number((await res.json())?.data?.[0]?.playing);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch { return 0; }
}

async function pool(items, n, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const idx = i++; await fn(items[idx], idx); }
  });
  await Promise.all(workers);
}

// ---------- export ----------
// Two ways a store is read:
//  full   - list every key and read every entry (small stores, first copies, --full).
//  marked - read only what the game marked as changed since the last run (BackupChanges_v1, written by the
//           game's BackupMarks module), plus a rotating slice of known keys (every key re-checked every
//           sweepSlices runs), plus, once a day, any listed key that has never been backed up.
const sliceOf = (key, n) => createHash('md5').update(key).digest().readUInt32BE(0) % n;

async function readChangeMarks(rbx, u, sinceMs) {
  const ct = CONFIG.changeTracking;
  const nowH = Math.floor(Date.now() / 3600e3);
  const fromH = Math.max(Math.floor(sinceMs / 3600e3) - 1, nowH - ct.ringHours + 1);
  const byStore = new Map();
  let buckets = 0;
  for (let h = fromH; h <= nowH; h++) {
    for (let sh = 0; sh < ct.shards; sh++) {
      const e = await rbx.getEntry(u, ct.store, `h${h % ct.ringHours}_${sh}`);
      if (!e || !e.value || e.value.h !== h) continue;
      buckets++;
      for (const mark of e.value.k || []) {
        for (const [ds, prefix] of CONFIG.markCodes[String(mark)[0]] || []) {
          if (!byStore.has(ds)) byStore.set(ds, new Set());
          byStore.get(ds).add(prefix + String(mark).slice(1));
        }
      }
    }
  }
  const erase = await rbx.getEntry(u, ct.store, ct.eraseKey);
  const eraseIds = (erase?.value?.list || []).map((r) => Number(r.u)).filter((n) => Number.isInteger(n) && n > 0);
  return { byStore, buckets, hours: nowH - fromH + 1, eraseIds };
}

async function cmdExport(args) {
  const u = universeArg(args.universe);
  const startedMs = Date.now();
  // Roblox's read budget is shared by the whole game: 300 + 40 per player online, per minute.
  // Take a small share of it (base 150 + 5 per player, capped) so the backup keeps up at any size
  // while the game's own saves keep over 90% of the budget.
  const ccu = await playersOnline(u);
  const readRate = Math.min(CONFIG.readsPerMinuteMax || 1500,
    (CONFIG.readsPerMinute || 150) + (CONFIG.readsPerPlayer ?? 5) * ccu);
  const rbx = makeRoblox(need('ROBLOX_BACKUP_KEY'), { readsPerMinute: readRate });
  const deadline = startedMs + (CONFIG.timeBudgetMinutes || 80) * 60e3;
  const db = makeSupa();
  const stores = args.store ? String(args.store).split(',') : CONFIG.dataStores;
  const skip = (CONFIG.skipKeyPatterns || []).map((p) => new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const runId = `${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}-${u}`;
  const forgotten = await db.forgottenHashes();

  const { data: prev } = await db.call('GET',
    `/backup_runs?select=started_at&universe_id=eq.${u}&status=in.(ok,partial)&order=started_at.desc&limit=1`);
  const since = prev[0] ? Date.parse(prev[0].started_at) : null;
  const full = !!args.full || !since || !CONFIG.changeTracking;
  // A first copy that has not finished yet (no ok run) carries on where the last attempt stopped.
  const resume = !!args.resume || (!args.full && !since);
  const nSlices = CONFIG.sweepSlices || 84;
  const slot = Math.floor(Date.now() / (4 * 3600e3)) % nSlices;
  const listDue = !!args.list || new Date().getUTCHours() < 4;

  await db.call('POST', '/backup_runs', { body: { run_id: runId, universe_id: u }, prefer: 'return=minimal' });
  let marks = null;
  if (!full) {
    marks = await readChangeMarks(rbx, u, since);
    for (const id of marks.eraseIds) {
      if (forgotten.has(hashUser(id))) continue;
      await forgetUser(db, id);
      forgotten.add(hashUser(id));
    }
  }
  const how = full ? 'full read'
    : `changes since ${new Date(since).toISOString()} (${marks.buckets} mark buckets over ${marks.hours} h), ` +
      `sweep slice ${slot}/${nSlices}${listDue ? ', daily new-key list' : ''}`;
  log(`export ${runId}: ${stores.length} data stores, ${how}; ${ccu} players online, ${Math.round(readRate)} reads/min`);

  const t = { stores: 0, seen: 0, fresh: 0, errors: 0, missing: [], reads: 0, cut: 0 };
  for (const ds of stores) {
    const mode = full ? 'full' : (CONFIG.storeModes?.[ds] || 'full');
    const known = await db.latestRevisions(u, ds);
    let keys;
    let detail;
    if (mode === 'full') {
      const listed = await rbx.listKeys(u, ds);
      if (listed === null) { t.missing.push(ds); continue; }
      // --resume: a full copy that was interrupted skips the entries it already copied.
      keys = resume ? listed.filter((k) => !known.has(k)) : listed;
      detail = resume ? `${listed.length} keys, ${listed.length - keys.length} already copied` : `${listed.length} keys`;
    } else {
      const marked = marks.byStore.get(ds) || new Set();
      const want = new Set(marked);
      let sliced = 0, unseen = 0;
      for (const k of known.keys()) if (sliceOf(k, nSlices) === slot && !want.has(k)) { want.add(k); sliced++; }
      if (listDue) {
        const listed = await rbx.listKeys(u, ds);
        if (listed === null && known.size === 0) { t.missing.push(ds); continue; }
        for (const k of listed || []) if (!known.has(k) && !want.has(k)) { want.add(k); unseen++; }
      }
      keys = [...want];
      detail = `${marked.size} marked + ${sliced} sweep${listDue ? ` + ${unseen} never backed up` : ''}`;
    }
    t.stores++;
    const wanted = keys.filter((k) => !skip.some((re) => re.test(k)));
    let buf = [];
    let fresh = 0, errs = 0;
    const flush = async () => { const b = buf; buf = []; await db.insertBackups(b); };
    await pool(wanted, CONFIG.readWorkers || 12, async (key) => {
      // Out of time: stop cleanly instead of being killed. The run is then 'interrupted', so the next run
      // starts from the same point and nothing marked is skipped.
      if (Date.now() > deadline) { t.cut++; return; }
      try {
        t.reads++;
        const e = await rbx.getEntry(u, ds, key);
        if (!e) { if (mode === 'full') throw new Error('listed but could not be read (404)'); return; } // marked, now gone
        if (e.state === 'DELETED') return;
        t.seen++;
        const uid = userIdOf(key, e);
        if (uid && forgotten.has(hashUser(uid))) return;
        if (!uid && keyHasForgottenId(key, forgotten)) return;
        if (known.get(key) === e.revisionId) return;
        const json = JSON.stringify(e.value);
        buf.push({
          universe_id: u, datastore: ds, scope: 'global', entry_key: key, user_id: uid,
          revision_id: e.revisionId, revision_time: e.revisionCreateTime || null, run_id: runId,
          size_bytes: Buffer.byteLength(json), users: e.users || null, attributes: e.attributes ?? null,
          data_gz: gzipSync(Buffer.from(json, 'utf8')).toString('base64'),
        });
        fresh++;
        if (buf.length >= 25) await flush();
      } catch (err) {
        errs++;
        console.error(`  ! ${ds}/${process.env.CI ? String(key).replace(/\d{4,}/g, '<id>') : key}: ${err.message}`);
      }
    });
    await flush();
    t.fresh += fresh; t.errors += errs;
    log(`  ${ds} [${mode}]: ${detail}, ${keys.length - wanted.length} Studio/QA skipped, ${fresh} new or changed, ${errs} errors`);
  }

  const status = t.cut ? 'interrupted' : t.errors === 0 ? 'ok' : t.seen > 0 ? 'partial' : 'failed';
  const bits = [full ? 'full' : 'changes'];
  if (t.cut) bits.push(`out of time, ${t.cut} reads left for the next run`);
  if (t.missing.length) bits.push(`not found: ${t.missing.join(', ')}`);
  if (marks?.eraseIds.length) bits.push(`erase requests: ${marks.eraseIds.length}`);
  const note = bits.join('; ');
  await db.call('PATCH', `/backup_runs?run_id=eq.${encodeURIComponent(runId)}`, {
    body: { finished_at: new Date().toISOString(), status, stores: t.stores, entries_seen: t.seen,
            entries_new: t.fresh, errors: t.errors, note },
    prefer: 'return=minimal',
  });
  log(`done: ${status}. ${t.reads} reads, ${t.seen} entries found, ${t.fresh} saved, ${t.errors} errors. ${note}`);
  if (status !== 'ok') process.exitCode = 1;
}

// ---------- prune ----------
async function cmdPrune() {
  const db = makeSupa();
  const { data } = await db.call('POST', '/rpc/prune_backups', { body: {} });
  log(`prune: removed ${data} old copies`);
}

// ---------- status ----------
async function cmdStatus() {
  const db = makeSupa();
  const { data: runs } = await db.call('GET', '/backup_runs?select=*&order=started_at.desc&limit=10');
  console.log('Last runs:');
  for (const r of runs) {
    console.log(`  ${r.run_id}  ${r.status.padEnd(7)} read ${r.entries_seen}, saved ${r.entries_new}, errors ${r.errors}${r.note ? '  (' + r.note + ')' : ''}`);
  }
  const { headers } = await db.call('HEAD', '/save_backups?select=id', { prefer: 'count=exact' });
  const { headers: h2 } = await db.call('HEAD', '/latest_backups?select=id', { prefer: 'count=exact' });
  console.log(`Stored copies: ${headers.get('content-range')?.split('/')[1]}  (entries with a backup: ${h2.get('content-range')?.split('/')[1]})`);
}

// ---------- local copy ----------
async function cmdPull(args) {
  const db = makeSupa();
  const root = join(HERE, CONFIG.localCopyDir || 'local-copy');
  const filter = args.universe ? `&universe_id=eq.${universeArg(args.universe)}` : '';
  const rows = await db.selectAll(
    `/latest_backups?select=universe_id,datastore,entry_key,user_id,revision_id,captured_at,data_gz${filter}&order=universe_id,datastore,entry_key`, 200);
  const index = [];
  for (const r of rows) {
    const dir = join(root, String(r.universe_id), r.datastore);
    mkdirSync(dir, { recursive: true });
    const file = encodeURIComponent(r.entry_key) + '.json.gz';
    writeFileSync(join(dir, file), Buffer.from(r.data_gz, 'base64'));
    index.push({ universe_id: r.universe_id, datastore: r.datastore, entry_key: r.entry_key, user_id: r.user_id,
                 revision_id: r.revision_id, captured_at: r.captured_at, file: join(String(r.universe_id), r.datastore, file) });
  }
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'index.json'), JSON.stringify({ pulled_at: new Date().toISOString(), entries: index }, null, 1));
  log(`pull: ${rows.length} newest saves written to ${root}`);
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

async function restoreOne(rbx, db, row, { dst, toStore, force, dryRun, keySuffix = '' }) {
  const backup = unpackValue(row.data_gz);
  const key = row.entry_key + keySuffix;
  const cur = await rbx.getEntry(dst, toStore, key);
  let value = backup;
  if (cur && cur.state !== 'DELETED') {
    if (isProfile(cur.value) && cur.value.MetaData?.ActiveSession && !force) {
      return { key, result: 'skipped: player is in a game (session lock). Kick them or wait, or use --force' };
    }
    if (isProfile(cur.value) && isProfile(backup)) value = { ...cur.value, Data: backup.Data };
    if (!dryRun) {
      const json = JSON.stringify(cur.value);
      await db.insertBackups([{
        universe_id: dst, datastore: toStore, scope: 'global', entry_key: key, user_id: row.user_id,
        revision_id: cur.revisionId, revision_time: cur.revisionCreateTime || null,
        run_id: `pre-restore-${new Date().toISOString()}`, size_bytes: Buffer.byteLength(json),
        users: cur.users || null, attributes: cur.attributes ?? null, data_gz: packValue(cur.value),
      }]);
    }
  } else if (isProfile(backup)) {
    value = { ...backup, MetaData: { ...backup.MetaData } };
    delete value.MetaData.ActiveSession;
    delete value.MetaData.ForceLoadSession;
  }
  if (dryRun) return { key, result: `would write (${cur ? 'replace' : 'create'})` };
  await rbx.putEntry(dst, toStore, key, {
    value, users: row.users || cur?.users, attributes: row.attributes ?? cur?.attributes, etag: cur?.etag,
  });
  const after = await rbx.getEntry(dst, toStore, key);
  const want = isProfile(backup) ? backup.Data : backup;
  const got = isProfile(after?.value) ? after.value.Data : after?.value;
  const ok = canonical(want) === canonical(got);
  return { key, result: ok ? 'restored and verified' : 'WRITTEN BUT DOES NOT MATCH', ok };
}

async function cmdRestore(args) {
  const src = universeArg(args.universe);
  const dst = restoreTarget(args, src);
  const ds = args.store || 'PlayerData';
  const toStore = args['to-store'] || ds;
  if (args.user === undefined || args.user === true) throw new Error('--user <userId> is required');
  const uid = Number(args.user);
  const at = args.at ? new Date(args.at).toISOString() : new Date().toISOString();
  const db = makeSupa();
  const q = `/save_backups?select=*&universe_id=eq.${src}&datastore=eq.${encodeURIComponent(ds)}&user_id=eq.${uid}` +
    `&captured_at=lte.${encodeURIComponent(at)}&run_id=not.like.pre-restore*&order=captured_at.desc&limit=1`;
  const { data } = await db.call('GET', q);
  if (!data.length) throw new Error(`No backup of user ${uid} in ${ds} (universe ${src}) at or before ${at}`);
  const row = data[0];
  log(`backup found: ${row.entry_key}, captured ${row.captured_at}, revision ${row.revision_id}`);
  const rbx = makeRoblox(need('ROBLOX_RESTORE_KEY'));
  const r = await restoreOne(rbx, db, row, { dst, toStore, force: !!args.force, dryRun: !!args['dry-run'], keySuffix: keySuffixArg(args) });
  log(`${r.key} -> universe ${dst} / ${toStore}: ${r.result}`);
  if (r.ok === false || r.result.startsWith('skipped')) process.exitCode = 1;
}

async function cmdRestoreAll(args) {
  const src = universeArg(args.universe);
  const dst = restoreTarget(args, src);
  if (String(args.confirm) !== String(dst)) {
    throw new Error(`restore-all overwrites every save in universe ${dst}. Repeat its id: --confirm ${dst}`);
  }
  const at = args.at ? new Date(args.at).toISOString() : new Date().toISOString();
  const stores = args.store ? String(args.store).split(',') : CONFIG.dataStores;
  const db = makeSupa();
  const rbx = makeRoblox(need('ROBLOX_RESTORE_KEY'));
  const forgotten = await db.forgottenHashes();
  let total = 0, good = 0, skipped = 0, bad = 0;
  for (const ds of stores) {
    const toStore = args['to-store'] ? (stores.length === 1 ? args['to-store'] : `${ds}${args['to-store']}`) : ds;
    const rows = await db.selectAll(
      `/rpc/backups_as_of?p_universe=${src}&p_datastore=${encodeURIComponent(ds)}&p_at=${encodeURIComponent(at)}&order=entry_key`, 100);
    if (!rows.length) continue;
    log(`${ds}: ${rows.length} saves -> universe ${dst} / ${toStore}`);
    await pool(rows, 3, async (row) => {
      if (row.user_id && forgotten.has(hashUser(row.user_id))) { skipped++; return; }
      total++;
      try {
        const r = await restoreOne(rbx, db, row, { dst, toStore, force: !!args.force, dryRun: !!args['dry-run'], keySuffix: keySuffixArg(args) });
        if (r.ok) good++; else if (r.result.startsWith('skipped')) { skipped++; console.log(`  ${r.key}: ${r.result}`); }
        else if (r.ok === false) { bad++; console.error(`  ! ${r.key}: ${r.result}`); }
      } catch (err) { bad++; console.error(`  ! ${row.entry_key}: ${err.message}`); }
    });
  }
  log(`restore-all: ${total} saves, ${good} restored and verified, ${skipped} skipped, ${bad} failed`);
  if (bad) process.exitCode = 1;
}

// ---------- forget (right to erasure) ----------
async function cmdForget(args) {
  if (args.user === undefined || args.user === true) throw new Error('--user <userId> is required');
  const uid = Number(args.user);
  if (!Number.isInteger(uid) || uid <= 0) throw new Error('bad --user');
  await forgetUser(makeSupa(), uid);
  log('Also delete their save in the game\'s data stores (Roblox requires both).');
}

// Keys like a TradeLog "<a>_<b>_<time>" hold user ids with no user_id column: match whole numbers only,
// so forgetting 123 never touches 51123456.
const idInKey = (uid) => new RegExp(`(^|[^0-9])${uid}([^0-9]|$)`);
function keyHasForgottenId(key, forgotten) {
  for (const m of String(key).match(/\d{3,}/g) || []) if (forgotten.has(hashUser(Number(m)))) return true;
  return false;
}

async function forgetUser(db, uid) {
  await db.call('POST', '/forgotten_users?on_conflict=user_hash', {
    body: { user_hash: hashUser(uid) }, prefer: 'resolution=ignore-duplicates,return=minimal',
  });
  const a = await db.call('DELETE', `/save_backups?user_id=eq.${uid}`, { prefer: 'return=minimal,count=exact' });
  const b = await db.call('DELETE', `/save_backups?user_id=is.null&entry_key=match.${encodeURIComponent(`(^|[^0-9])${uid}([^0-9]|$)`)}`, { prefer: 'return=minimal,count=exact' });
  const n = (h) => Number(h.get('content-range')?.split('/')[1] || 0);
  let files = 0;
  const root = join(HERE, CONFIG.localCopyDir || 'local-copy');
  const walk = (d) => { if (!existsSync(d)) return; for (const f of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, f.name);
    if (f.isDirectory()) walk(p); else if (idInKey(uid).test(decodeURIComponent(f.name))) { rmSync(p); files++; }
  } };
  walk(root);
  log(`forget ${process.env.CI ? 'player' : uid}: ${n(a.headers) + n(b.headers)} backup rows and ${files} local files deleted; future exports skip them.`);
}

// ---------- main ----------
const HELP = `Ascendia save backup
  node backup.mjs export   --universe testing|live|<id> [--store A,B] [--full] [--list] [--resume]
  node backup.mjs prune
  node backup.mjs status
  node backup.mjs pull     [--universe <id>]                 newest save of everyone -> local-copy/
  node backup.mjs restore  --universe <src> --user <userId> [--store PlayerData] [--at 2026-12-10T12:00:00Z]
                           [--to-universe <dst>] [--to-store <name>] [--key-suffix _X] [--dry-run] [--force]
  node backup.mjs restore-all --universe <src> --to-universe <dst> --confirm <dst> [--store A,B] [--at ...]
                           [--to-store <suffix>] [--key-suffix _X] [--dry-run] [--force]
  node backup.mjs forget   --user <userId>
Writes to the live universe also need --allow-live.`;

const args = parseArgs(process.argv.slice(2));
const cmds = { export: cmdExport, prune: cmdPrune, status: cmdStatus, pull: cmdPull, restore: cmdRestore,
               'restore-all': cmdRestoreAll, forget: cmdForget };
const cmd = cmds[args._[0]];
if (!cmd) { console.log(HELP); process.exit(args._[0] && args._[0] !== 'help' ? 1 : 0); }
cmd(args).catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
