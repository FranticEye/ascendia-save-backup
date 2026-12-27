// The backup itself: export, prune, forget, and reading copies back. Everything outside (Roblox, Supabase, the
// clock) is passed in, so test/offline.mjs can run it against fakes.
import { gunzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { packMember, unpackMember, cut } from './bundle.mjs';
import { log, sha256, hashUser, userIdsOf, keyHasForgottenId, pool, chunks, cmpKey, maskKey, maskText, sleep, GB, gb } from './util.mjs';

const HOUR = 3600e3, DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString();

// ---------- size guard ----------
// The Pro plan includes 100 GB of files and 8 GB of database. Past that Supabase would either bill or (spend cap on)
// stop the project, so the tool thins its own history first and refuses to add more well before the limit.
export function guardLevel(cfg, usage) {
  const g = cfg.sizeGuard;
  const files = usage.storage_bytes / GB, db = usage.db_bytes / GB;
  let level = 0;
  g.steps.forEach((s, i) => { if (files >= s.storageGB || db >= s.databaseGB) level = i; });
  return { level, ...g.steps[level], files, db, stop: files >= g.stopStorageGB || db >= g.stopDatabaseGB };
}
async function checkRoom(db, cfg) {
  const usage = await db.usage();
  const g = guardLevel(cfg, usage);
  if (g.stop) {
    const e = new Error(`SIZE GUARD: ${gb(usage.storage_bytes)} of files (stop at ${cfg.sizeGuard.stopStorageGB} GB), ` +
      `${gb(usage.db_bytes)} of database (stop at ${cfg.sizeGuard.stopDatabaseGB} GB). Nothing more is added, so the plan's limits are never passed.`);
    e.fatal = true;
    throw e;
  }
  return g;
}

// ---------- one writer at a time ----------
export async function withLock(db, name, fn, { waitMs = 0 } = {}) {
  const holder = `${name}-${randomBytes(4).toString('hex')}`;
  const until = Date.now() + waitMs;
  while (!(await db.takeLock(holder, 600))) {
    if (Date.now() >= until) throw new Error('another backup, prune or forget is running right now. Try again when it is done.');
    log('waiting for the running backup to finish...');
    await sleep(30000);
  }
  const lock = { lost: false };
  const timer = setInterval(() => {
    db.takeLock(holder, 600).then((ok) => { if (!ok) lock.lost = true; }, () => {});
  }, 120000);
  timer.unref?.();
  try { return await fn(lock); } finally {
    clearInterval(timer);
    await db.releaseLock(holder).catch(() => {});
  }
}

// ---------- writing bundles ----------
const bundlePath = (u, at, tag) => `${u}/${iso(at).slice(0, 10)}/${tag}-${randomBytes(6).toString('hex')}.gz`;

class Writer {
  constructor(db, cfg, u, { now, runId, runNo, preRestore = false }) {
    Object.assign(this, { db, cfg, u, now, runId, runNo, preRestore, parts: [], rows: [], bytes: 0, chain: Promise.resolve(), waiting: 0, failed: null });
    this.total = { saves: 0, bytes: 0, json: 0, bundles: 0 };
  }
  async add({ ds, storeId, key, entry }) {
    const at = iso(this.now());
    const ids = userIdsOf(key, entry);
    const { gz, size } = packMember({
      u: this.u, ds, k: key, rev: entry.revisionId, rt: entry.revisionCreateTime || null, at, run: this.runId,
      ...(this.preRestore ? { pre: true } : {}), users: entry.users || null, attributes: entry.attributes ?? null,
    }, entry.value);
    this.rows.push({ s: storeId, k: key, t: at, u: ids[0] ?? null, ...(ids.length > 1 ? { x: ids } : {}), v: entry.revisionId,
      w: entry.revisionCreateTime || null, n: size, o: this.bytes, l: gz.length, ...(this.preRestore ? { p: true } : {}), r: this.runNo ?? null });
    this.parts.push(gz);
    this.bytes += gz.length;
    this.total.saves++; this.total.bytes += gz.length; this.total.json += size;
    if (this.bytes >= this.cfg.bundleBytes || this.rows.length >= 4000) this.cutOff();
    while (this.waiting > 4 && !this.failed) await sleep(50); // uploads are behind: let them catch up, keep memory small
    if (this.failed) throw this.failed;
  }
  cutOff() {
    if (!this.rows.length) return;
    const buf = Buffer.concat(this.parts), rows = this.rows;
    this.parts = []; this.rows = []; this.bytes = 0; this.waiting++;
    this.chain = this.chain.then(async () => {
      if (this.failed) return;
      if (this.total.bundles % 50 === 49) await checkRoom(this.db, this.cfg);
      const at = this.now();
      const path = bundlePath(this.u, at, this.preRestore ? 'pre-restore' : `run${this.runNo ?? 0}`);
      await this.db.upload(path, buf);
      await this.db.commitBundle({ universe_id: this.u, path, bytes: buf.length, entries: rows.length, sha256: sha256(buf),
        next_check: iso(at + (this.preRestore ? 30 : this.cfg.sizeGuard.steps[0].allDays) * DAY) }, rows);
      this.total.bundles++;
    }).catch((e) => { e.fatal = true; this.failed ||= e; }).finally(() => { this.waiting--; });
  }
  // Everything added so far is stored and indexed when this returns.
  async flush() { this.cutOff(); await this.chain; if (this.failed) throw this.failed; }
}

// ---------- export ----------
// Order of work in one run:
//   1. first copy   list every key page by page and read every save; the place is remembered, so it resumes.
//   2. changes      what the game marked as changed (BackupChanges_v1), a few hours at a time; the place is remembered.
//   3. small stores read in full (guilds and the like).
//   4. new keys     a slow walk over the key lists, some pages per run, for saves the marks missed.
//   5. sweep        re-reads a slice of all known saves per run, so everything is re-checked every couple of weeks.
export async function exportUniverse({ rbx, db, cfg, u, now = Date.now, budgetMs, firstCopyMs = budgetMs, full = false, stores = cfg.dataStores }) {
  const startedAt = now();
  let deadline = startedAt + budgetMs;
  const runId = `${iso(startedAt).replace(/\.\d+Z$/, 'Z')}-${u}`;
  const skipRe = (cfg.skipKeyPatterns || []).map((p) => new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const t = { reads: 0, seen: 0, fresh: 0, errors: 0, gone: 0, missing: [], notes: [] };
  const subset = stores !== cfg.dataStores;

  return withLock(db, `export-${u}`, async (lock) => {
    const runNo = await db.startRun(runId, u);
    let status = 'failed', note = '', state;
    const w = new Writer(db, cfg, u, { now, runId, runNo });
    const outOfTime = () => now() > deadline;
    try {
      await checkRoom(db, cfg);
      await db.ensureBucket();
      state = await db.getState(u);
      const forgotten = await db.forgottenHashes();
      const ids = new Map();
      const storeId = async (ds) => { if (!ids.has(ds)) ids.set(ds, await db.storeId(u, ds)); return ids.get(ds); };
      const save = async () => {
        if (lock.lost) { const e = new Error('lost the backup lock'); e.fatal = true; throw e; }
        await w.flush();
        if (!subset) await db.saveState(u, state);
      };
      const retry = new Map((state.retry || []).map(([ds, k]) => [`${ds}\n${k}`, [ds, k]]));
      const keepRetry = () => { state.retry = [...retry.values()].slice(0, 20000); };

      // Reads the keys and stores what is new. `since`: skip keys already copied after that moment (first copy).
      // `onlyUnknown`: skip keys that have any copy (new-key walk). Returns false when time ran out.
      const readKeys = async (ds, keys, { since, onlyUnknown, knownRevs } = {}) => {
        const sid = await storeId(ds);
        const wanted = [...new Set(keys)].filter((k) => !skipRe.some((re) => re.test(k)) && !keyHasForgottenId(k, forgotten));
        for (const group of chunks(wanted, cfg.readChunk || 5000)) {
          if (outOfTime()) return false;
          const known = knownRevs || new Map();
          if (!knownRevs) await pool(chunks(group, 1000), 3, async (ks) => { for (const [k, v] of await db.known(sid, ks)) known.set(k, v); });
          const todo = group.filter((k) => { const c = known.get(k); return !c || (!onlyUnknown && !(since && c.at >= since)); });
          let left = 0;
          await pool(todo, cfg.readWorkers || 64, async (key) => {
            if (outOfTime()) { left++; return; }
            t.reads++;
            let e;
            try { e = await rbx.getEntry(u, ds, key); } catch (err) {
              t.errors++;
              if (t.errors <= 20) console.error(`  ! ${ds}/${maskKey(key)}: ${maskText(err.message)}`);
              if (err.status === 401 || err.status === 403) { err.fatal = true; throw err; }
              if (t.errors > 200 && t.errors > t.reads * 0.05) { const f = new Error(`${t.errors} of ${t.reads} reads failed: stopping`); f.fatal = true; throw f; }
              retry.set(`${ds}\n${key}`, [ds, key]);
              return;
            }
            retry.delete(`${ds}\n${key}`);
            if (!e || e.state === 'DELETED') { t.gone++; return; }
            t.seen++;
            if (userIdsOf(key, e).some((id) => forgotten.has(hashUser(id)))) return;
            if (known.get(key)?.rev === e.revisionId) return;
            t.fresh++;
            await w.add({ ds, storeId: sid, key, entry: e });
          });
          if (left) return false;
        }
        return true;
      };

      // Walks a store's key list from a remembered page. `done` is called with the next page token after each batch
      // is safely stored. Listing runs one batch ahead of reading.
      const walk = async (ds, token, opts, pageLimit, onBatch) => {
        const list = async (from) => {
          const keys = [];
          let next = from, pages = 0, missing = false;
          do {
            const p = await rbx.listPage(u, ds, next);
            if (!p) { missing = true; next = ''; break; }
            for (const k of p.keys) keys.push(k);
            next = p.next; pages++;
          } while (next && pages < (cfg.listBatchPages || 40) && !outOfTime());
          return { keys, next, pages, missing };
        };
        let pages = 0, ahead = list(token);
        for (;;) {
          let b;
          try { b = await ahead; } catch (e) {
            if (e.status === 400 && token) { // the remembered page is no longer valid: start this store again
              log(`  ${ds}: saved list position expired, listing again from the start`);
              token = ''; ahead = list(''); continue;
            }
            throw e;
          }
          pages += b.pages;
          const more = b.next && pages < pageLimit;
          if (more) { ahead = list(b.next); ahead.catch(() => {}); }
          if (b.missing) { t.missing.push(ds); await onBatch('', 0); return true; }
          if (!(await readKeys(ds, b.keys, opts))) return false;
          await onBatch(b.next, b.keys.length);
          token = b.next;
          if (!more) return !b.next;
          if (outOfTime()) return false;
        }
      };

      // ----- 1. first copy -----
      const ct = cfg.changeTracking;
      const gapH = state.marksSince ? (startedAt - Date.parse(state.marksSince)) / HOUR : Infinity;
      if (!state.full && (full || !state.fullDoneAt || gapH > ct.ringHours - 6)) {
        if (state.fullDoneAt && !full) t.notes.push(`marks were ${Math.round(gapH)} h old, so everything is read again`);
        state.full = { startedAt: iso(startedAt), stores: {} };
      }
      let onTime = true;
      const didFull = !!state.full;
      if (state.full) {
        deadline = startedAt + firstCopyMs;
        const since = Date.parse(state.full.startedAt);
        log(`export ${runId}: first copy (started ${state.full.startedAt}), ${stores.length} data stores`);
        for (const ds of stores) {
          const s = (state.full.stores[ds] ||= { cursor: '', keys: 0, done: false });
          if (s.done) continue;
          const f0 = t.fresh;
          onTime = await walk(ds, s.cursor, { since }, Infinity, async (next, n) => {
            s.cursor = next; s.keys += n; s.done = !next;
            keepRetry(); await save();
            log(`  ${ds}: ${s.keys} keys listed, ${t.fresh - f0} saved, ${t.errors} errors`);
          });
          if (!onTime) break;
        }
        if (onTime && !subset) {
          state.marksSince = state.full.startedAt; state.fullDoneAt = iso(now()); state.full = null;
          await save();
        }
      }

      // ----- 2-5. changes -----
      if (onTime && !subset) {
        const since = Date.parse(state.marksSince);
        const eraseIds = await readEraseList(rbx, cfg, u);
        const fresh = eraseIds.filter((id) => !forgotten.has(hashUser(id)));
        if (fresh.length) {
          await w.flush();
          const r = await forgetInside(db, cfg, fresh, { now });
          for (const id of fresh) forgotten.add(hashUser(id));
          if (r.held.length) state.eraseOldLater = [...new Set([...(state.eraseOldLater || []), ...r.held])];
          await save();
          t.notes.push(`erase requests: ${fresh.length}`);
        }
        if (state.eraseOldLater?.length && !cfg.oldRowsLocked) { // what was held back while the old table was locked
          for (const id of state.eraseOldLater) await db.oldForget(id);
          state.eraseOldLater = null;
          await save();
        }
        const again = [...retry.values()];
        for (const ds of new Set(again.map((r) => r[0]))) onTime &&= await readKeys(ds, again.filter((r) => r[0] === ds).map((r) => r[1]));

        const nowH = Math.floor(startedAt / HOUR);
        const fromH = Math.max(Math.floor(since / HOUR) - 1, nowH - ct.ringHours + 1);
        const done = new Map();
        let marked = 0, buckets = 0;
        for (let h = fromH; h <= nowH && onTime; h += cfg.markChunkHours || 6) {
          const toH = Math.min(nowH, h + (cfg.markChunkHours || 6) - 1);
          const m = await readMarks(rbx, cfg, u, h, toH);
          buckets += m.buckets;
          for (const [ds, set] of m.byStore) {
            if (!done.has(ds)) done.set(ds, new Set());
            const seen = done.get(ds);
            const keys = [...set].filter((k) => !seen.has(k)); // already read in this run: newer than any mark
            marked += keys.length;
            if (!(await readKeys(ds, keys))) { onTime = false; break; }
            for (const k of keys) seen.add(k);
          }
          if (onTime) { state.marksSince = iso(Math.min(startedAt, (toH + 1) * HOUR)); keepRetry(); await save(); }
        }
        log(`export ${runId}: changes since ${iso(since)}: ${buckets} mark buckets over ${nowH - fromH + 1} h, ${marked} marked entries, ${t.fresh} saved so far`);

        const small = stores.filter((ds) => cfg.storeModes?.[ds] !== 'marked');
        if (onTime && !didFull) for (const ds of small) {
          const f0 = t.fresh; let n = 0;
          onTime = await walk(ds, '', {}, Infinity, async (_, k) => { n += k; });
          log(`  ${ds}: read in full, ${n} keys, ${t.fresh - f0} new or changed`);
          if (!onTime) break;
        }
        // From here on it is safety-net work: running out of time only means the next run goes on from there.
        const big = stores.filter((ds) => cfg.storeModes?.[ds] === 'marked');
        if (onTime && !didFull && big.length) {
          const wk = (state.walk ||= { store: big[0], cursor: '' });
          let pages = cfg.walkPagesPerRun || 1500, f0 = t.fresh, keys = 0;
          for (let i = 0; i < big.length && pages > 0 && !outOfTime(); i++) {
            if (!big.includes(wk.store)) { wk.store = big[0]; wk.cursor = ''; }
            const ended = await walk(wk.store, wk.cursor, { onlyUnknown: true }, pages, async (next, n) => {
              wk.cursor = next; keys += n; pages -= Math.ceil(n / 256) || 1; keepRetry(); await save();
            });
            if (!ended) break;
            wk.store = big[(big.indexOf(wk.store) + 1) % big.length]; wk.cursor = '';
          }
          log(`  new-key walk: ${keys} keys listed, ${t.fresh - f0} never backed up before`);
          const sw = (state.sweep ||= { store: big[0], after: '' });
          let budget = cfg.sweepKeysPerRun || 20000, swept = 0;
          f0 = t.fresh;
          for (let turns = 0; budget > 0 && turns <= big.length && !outOfTime();) {
            if (!big.includes(sw.store)) { sw.store = big[0]; sw.after = ''; }
            const page = await db.copiesPage(await storeId(sw.store), sw.after, Math.min(1000, budget), iso(now() + HOUR));
            if (page.scanned) {
              const revs = new Map(page.rows.map((r) => [r.k, { rev: r.v, at: Date.parse(r.t) }]));
              if (!(await readKeys(sw.store, [...revs.keys()], { knownRevs: revs }))) break;
              budget -= page.scanned; swept += page.scanned; sw.after = page.last;
            }
            if (page.scanned < 1000 && budget > 0) { sw.store = big[(big.indexOf(sw.store) + 1) % big.length]; sw.after = ''; turns++; }
          }
          log(`  sweep: ${swept} known saves re-checked, ${t.fresh - f0} had changed without a mark`);
        }
      }
      keepRetry();
      await save();
      status = !onTime ? 'interrupted' : t.errors === 0 ? 'ok' : 'partial';
      if (!onTime) {
        t.notes.push(state.full ? `first copy goes on next run (${Object.values(state.full.stores).reduce((a, s) => a + s.keys, 0)} keys done)` : `out of time, goes on from ${state.marksSince}`);
      }
      if (retry.size) t.notes.push(`${retry.size} entries to try again next run`);
    } catch (e) {
      t.notes.push(maskText(e.message).slice(0, 300));
      // What was read is still worth keeping, unless storing itself is what failed.
      if (!w.failed) await w.flush().catch(() => {});
      status = 'failed';
    }
    if (t.missing.length) t.notes.push(`not found: ${[...new Set(t.missing)].join(', ')}`);
    note = [didNote(state, t), ...t.notes].filter(Boolean).join('; ');
    await db.reportDownloads?.().catch(() => {});
    await db.finishRun(runId, { finished_at: iso(now()), status, stores: stores.length, entries_seen: t.seen, entries_new: t.fresh, errors: t.errors, note });
    const avg = w.total.saves ? `average save ${Math.round(w.total.json / w.total.saves)} bytes as JSON, ${Math.round(w.total.bytes / w.total.saves)} stored` : 'nothing new';
    log(`done: ${status}. ${t.reads} reads, ${t.seen} found, ${t.gone} gone, ${w.total.saves} saved in ${w.total.bundles} bundles (${gb(w.total.bytes)}; ${avg}), ${t.errors} errors, ` +
      `${rbx.stats?.tooMany ?? 0} "too many requests" answers. ${note}`);
    return { status, ...t, written: w.total, runId, state };
  });
}
const didNote = (state, t) => (state?.full ? 'first copy' : 'changes');

async function readMarks(rbx, cfg, u, fromH, toH) {
  const ct = cfg.changeTracking;
  const byStore = new Map();
  let buckets = 0;
  const jobs = [];
  for (let h = fromH; h <= toH; h++) for (let sh = 0; sh < ct.shards; sh++) jobs.push([h, sh]);
  await pool(jobs, 16, async ([h, sh]) => {
    const e = await rbx.getEntry(u, ct.store, `h${h % ct.ringHours}_${sh}`);
    if (!e || !e.value || e.value.h !== h) return;
    buckets++;
    for (const mark of e.value.k || []) {
      for (const [ds, prefix] of cfg.markCodes[String(mark)[0]] || []) {
        if (!byStore.has(ds)) byStore.set(ds, new Set());
        byStore.get(ds).add(prefix + String(mark).slice(1));
      }
    }
  });
  return { byStore, buckets };
}
async function readEraseList(rbx, cfg, u) {
  const erase = await rbx.getEntry(u, cfg.changeTracking.store, cfg.changeTracking.eraseKey);
  return [...new Set((erase?.value?.list || []).map((r) => Number(r.u)).filter((n) => Number.isInteger(n) && n > 0))];
}

// ---------- rewriting bundles (prune and forget) ----------
// Each plan is {id, universe_id, path, bytes, entries, sha256, drop:[offsets]}. What stays is copied byte for byte into
// one new file; the index moves over in one database step; only then are the old files deleted.
async function rewrite(db, plans, { now, keepNewest }) {
  const out = { dropped: 0, moved: 0, down: 0, up: 0 };
  const drop = [], moves = [], parts = [];
  let size = 0;
  const partial = plans.filter((p) => p.drop.length < p.entries);
  const rows = partial.length ? await db.bundleRows(partial.map((p) => p.id)) : [];
  for (const p of plans) {
    const gone = new Set(p.drop);
    for (const o of gone) drop.push([p.id, o]);
    if (gone.size >= p.entries) continue; // nothing in it stays: no need to download it
    const buf = await db.download(p.path);
    if (!buf || buf.length !== p.bytes || sha256(buf) !== p.sha256) throw new Error(`bundle ${p.id} in storage does not match its checksum: left alone`);
    out.down += buf.length;
    for (const [b, o, l] of rows) {
      if (b !== p.id || gone.has(o)) continue;
      moves.push([b, o, size]); parts.push(cut(buf, o, l)); size += l;
    }
  }
  let fresh = null;
  if (moves.length) {
    const buf = Buffer.concat(parts, size);
    fresh = { universe_id: plans[0].universe_id, path: bundlePath(plans[0].universe_id, now(), 'kept'), bytes: size, entries: moves.length,
              sha256: sha256(buf), next_check: iso(now() + 7 * DAY) };
    await db.upload(fresh.path, buf);
    out.up += size;
  }
  await db.swapBundles(plans.map((p) => p.id), drop, fresh, moves, keepNewest);
  await db.removeObjects(plans.map((p) => p.path));
  await db.clearDead();
  out.dropped = drop.length; out.moved = moves.length;
  return out;
}
const keptBytes = (p) => p.bytes * (1 - p.drop.length / p.entries);
// Groups plans of one universe so that each group fills about one new bundle.
function groupPlans(plans, target) {
  const groups = [];
  const open = new Map();
  for (const p of plans) {
    const g = open.get(p.universe_id);
    if (g && g.kept + keptBytes(p) <= target * 1.25 && g.plans.length < 25) { g.plans.push(p); g.kept += keptBytes(p); }
    else { const n = { plans: [p], kept: keptBytes(p) }; open.set(p.universe_id, n); groups.push(n); }
  }
  return groups.map((g) => g.plans);
}

async function cleanUnused(db, minutes) {
  let n = 0;
  for (;;) {
    const paths = await db.unusedObjects(minutes);
    if (!paths.length) break;
    await db.removeObjects(paths);
    n += paths.length;
    if (paths.length < 1000) break;
  }
  await db.clearDead();
  return n;
}

export async function prune({ db, cfg, now = Date.now, universe = null, budgetMs = 40 * 60e3 }) {
  return withLock(db, 'prune', async () => {
    const started = now(), usage = await db.usage(), g = guardLevel(cfg, usage);
    const total = { checked: 0, rewritten: 0, dropped: 0, moved: 0, down: 0, up: 0, skipped: 0, level: g.level };
    total.unused = await cleanUnused(db, 360);
    // Over a size step every bundle is looked at again now, not only the ones that are due.
    const due = iso(started + (g.level > 0 ? 6.9 * DAY : 0));
    const cap = cfg.sizeGuard.downloadGBPerMonth * GB - Number(usage.down_bytes_month || 0);
    let pending = [];
    const work = async (last) => {
      const groups = groupPlans(pending, cfg.bundleBytes);
      pending = last ? [] : groups.length ? groups.pop() : [];
      for (const plans of groups) {
        const need = plans.reduce((a, p) => a + (p.drop.length < p.entries ? p.bytes : 0), 0);
        if (need && total.down + need > cap) { total.skipped += plans.length; continue; }
        const r = await rewrite(db, plans, { now, keepNewest: true });
        total.rewritten += plans.length;
        for (const k of ['dropped', 'moved', 'down', 'up']) total[k] += r[k];
      }
    };
    const seen = new Set();
    while (now() - started < budgetMs) {
      const plan = await db.prunePlan({ universe, allDays: g.allDays, dailyDays: g.dailyDays, minShare: g.minShare, limit: 40, now: iso(started), due });
      total.checked += plan.checked;
      const fresh = plan.bundles.filter((b) => !seen.has(b.id));
      for (const b of fresh) seen.add(b.id);
      pending.push(...fresh);
      if (!plan.checked || (!fresh.length && plan.bundles.length)) break;
      if (plan.bundles.length) await work(true); // rewritten now, so they are not offered again
      if (total.skipped) break;
    }
    await db.reportDownloads?.();
    const after = await db.usage();
    log(`prune: level ${g.level} (all copies ${g.allDays} days, daily to ${g.dailyDays}). ${total.checked} bundles checked, ${total.rewritten} rewritten, ` +
      `${total.dropped} old copies removed, ${total.unused} unused files deleted. Now ${gb(after.storage_bytes)} files, ${gb(after.db_bytes)} database.` +
      (total.skipped ? ` Monthly download limit of the tool reached: ${total.skipped} bundles wait.` : ''));
    return total;
  }, { waitMs: 0 });
}

// ---------- forget (right to erasure) ----------
async function forgetInside(db, cfg, uids, { now }) {
  await db.addForgotten(uids); // first, so no later run copies them again
  let copies = 0, bundles = 0;
  for (const group of chunks(uids, 100)) {
    for (const plans of groupPlans(await db.forgetFind(group), cfg.bundleBytes)) {
      const r = await rewrite(db, plans, { now, keepNewest: false });
      copies += r.dropped; bundles += plans.length;
    }
    if ((await db.forgetFind(group)).length) throw new Error('some copies are still there after the erase: run it again');
  }
  // Files nothing points at may hold their bytes too.
  const unused = await cleanUnused(db, 0);
  // The old table: while config.oldRowsLocked is on its rows are only counted, and the ids come back as `held`.
  let old = 0;
  const held = cfg.oldRowsLocked ? [...uids] : [];
  for (const id of uids) {
    if (!cfg.oldRowsLocked) old += await db.oldForget(id);
    else old += await db.oldCountOf(id);
  }
  await db.reportDownloads?.();
  return { copies, bundles, unused, old, held };
}
export const forget = ({ db, cfg, uids, now = Date.now, waitMs = 0 }) =>
  db.addForgotten(uids).then(() => withLock(db, 'forget', () => forgetInside(db, cfg, uids, { now }), { waitMs }));

// ---------- reading copies back ----------
// The newest copy of every entry of a store at a moment, from both the bundles and the old table, in key order.
export async function* copiesAt({ db, u, ds, at, page = 500, newOnly = false }) {
  const sid = await db.storeId(u, ds);
  const stream = async function* (next) {
    for (let after = ''; ;) {
      const { rows, last, more } = await next(after);
      yield* rows;
      if (!more) return;
      after = last;
    }
  };
  const a = stream(async (after) => { const p = await db.copiesPage(sid, after, page, at); return { rows: p.rows, last: p.last, more: p.scanned === page }; });
  const b = stream(async (after) => { const rows = newOnly ? [] : await db.oldPage(u, ds, after, page, at); return { rows: rows.map((r) => ({ ...r, old: true })), last: rows.at(-1)?.k, more: rows.length === page }; });
  let x = (await a.next()).value, y = (await b.next()).value;
  while (x || y) {
    const c = !x ? 1 : !y ? -1 : cmpKey(x.k, y.k);
    if (c < 0) { yield x; x = (await a.next()).value; }
    else if (c > 0) { yield y; y = (await b.next()).value; }
    else { yield Date.parse(x.t) >= Date.parse(y.t) ? x : y; x = (await a.next()).value; y = (await b.next()).value; }
  }
}

export async function copyOfUser({ db, u, ds, uid, at }) {
  const a = await db.copyOfUser(await db.storeId(u, ds), uid, at);
  const b = await db.oldOfUser(u, ds, uid, at);
  if (!a) return b ? { ...b, old: true } : null;
  return !b || Date.parse(a.t) >= Date.parse(b.t) ? a : { ...b, old: true };
}

// Fetches the saves behind some copies. Returns a Map: copy -> {value, users, attributes, revision}.
export async function loadCopies(db, copies) {
  const out = new Map();
  const old = copies.filter((c) => c.old);
  const rows = old.length ? await db.oldRows(old.map((c) => c.id)) : new Map();
  for (const c of old) {
    const r = rows.get(c.id);
    if (r) out.set(c, { value: JSON.parse(gunzipSync(Buffer.from(r.data_gz, 'base64')).toString('utf8')), users: r.users, attributes: r.attributes, revision: c.v });
  }
  const byBundle = new Map();
  for (const c of copies) if (!c.old) { if (!byBundle.has(c.path)) byBundle.set(c.path, []); byBundle.get(c.path).push(c); }
  await pool([...byBundle], 8, async ([path, list]) => {
    const whole = list.length > 5 && list.reduce((n, c) => n + c.l, 0) > list[0].bytes * 0.2 ? await db.download(path) : null;
    for (const c of list) {
      const buf = whole ? cut(whole, c.o, c.l) : await db.range(path, c.o, c.l);
      if (!buf) continue; // the bundle was replaced a moment ago: the caller asks the index again
      const { header, value } = unpackMember(buf);
      if (header.k !== c.k || header.rev !== c.v) throw new Error('a copy in storage is not the one its index names');
      out.set(c, { value, users: header.users, attributes: header.attributes, revision: header.rev });
    }
  });
  return out;
}
export { Writer };
