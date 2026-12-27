// In-memory stand-ins for Supabase (same methods as lib/supabase.mjs, same rules as bundles.sql) and Roblox.
import { gzipSync } from 'node:zlib';
import { hashUser, cmpKey } from '../lib/util.mjs';

const DAY = 86400e3;
const ms = (t) => Date.parse(t);

export function fakeDb() {
  const S = { objects: new Map(), bundles: new Map(), copies: [], stores: [], state: new Map(), runs: [], forgotten: new Set(), dead: new Set(),
              lock: null, down: 0, month: 0, old: [], nextId: 1, extraStorage: 0, dbBytes: 1e9, failUpload: 0, failCommit: 0 };
  const checkObject = (p, n) => { if (S.objects.get(p)?.length !== n) throw new Error(`bundle ${p} is not in storage at ${n} bytes`); };
  const addBundle = (b) => { const id = S.nextId++; S.bundles.set(id, { id, ...b }); return id; };
  const newest = (store, key, at = Infinity) => S.copies.filter((c) => c.s === store && c.k === key && !c.p && ms(c.t) <= at).sort((a, b) => ms(b.t) - ms(a.t))[0];
  const view = (c) => ({ k: c.k, u: c.u, v: c.v, t: c.t, n: c.n, o: c.o, l: c.l, b: c.b, path: S.bundles.get(c.b).path, bytes: S.bundles.get(c.b).bytes });
  const plan = (id, drop) => ({ ...S.bundles.get(id), drop });
  const newestOld = (u, ds, at) => {
    const m = new Map();
    for (const r of S.old) if (r.universe_id === u && r.datastore === ds && ms(r.t) <= at && !r.pre && (!m.has(r.k) || ms(m.get(r.k).t) < ms(r.t))) m.set(r.k, r);
    return [...m.values()].sort((a, b) => cmpKey(a.k, b.k));
  };
  return {
    S,
    addOld(u, ds, key, uid, rev, t, value) {
      S.old.push({ id: S.old.length + 1, universe_id: u, datastore: ds, k: key, u: uid, v: rev, t, users: [`users/${uid}`], attributes: null,
        data_gz: gzipSync(JSON.stringify(value)).toString('base64') });
    },
    async ensureBucket() {},
    async upload(p, buf) { if (S.failUpload > 0 && --S.failUpload === 0) throw new Error('upload died'); S.objects.set(p, Buffer.from(buf)); },
    async download(p) { const b = S.objects.get(p); if (b) S.down += b.length; return b || null; },
    async range(p, o, l) { const b = S.objects.get(p); if (b) S.down += l; return b ? b.subarray(o, o + l) : null; },
    async removeObjects(ps) { for (const p of ps) S.objects.delete(p); },
    async reportDownloads() { S.month += S.down; S.down = 0; },
    async storeId(u, ds) { let i = S.stores.findIndex((s) => s[0] === u && s[1] === ds); if (i < 0) i = S.stores.push([u, ds]) - 1; return i + 1; },
    async known(store, keys) { const m = new Map(); for (const k of keys) { const c = newest(store, k); if (c) m.set(k, { rev: c.v, at: ms(c.t) }); } return m; },
    async commitBundle(b, rows) {
      if (S.failCommit > 0 && --S.failCommit === 0) throw new Error('commit died');
      checkObject(b.path, b.bytes);
      if (rows.length !== b.entries) throw new Error('entries');
      const id = addBundle(b);
      for (const r of rows) {
        if (S.copies.some((c) => c.s === r.s && c.k === r.k && c.t === r.t)) throw new Error('duplicate key');
        S.copies.push({ ...r, b: id });
      }
      return id;
    },
    async swapBundles(old, drop, fresh, moves, keepNewest) {
      const before = S.copies.map((c) => ({ ...c }));
      try {
        const gone = drop.map(([b, o]) => { const c = S.copies.find((x) => x.b === b && x.o === o); if (!c) throw new Error('drop not found'); return c; });
        if (keepNewest) for (const c of gone) if (!c.p && !S.copies.some((k) => k.s === c.s && k.k === c.k && !k.p && ms(k.t) > ms(c.t))) throw new Error('refusing to drop the newest copy');
        S.copies = S.copies.filter((c) => !gone.includes(c));
        let id = null;
        if (fresh) {
          checkObject(fresh.path, fresh.bytes);
          if (moves.length !== fresh.entries) throw new Error('moves');
          id = addBundle(fresh);
          const target = moves.map(([b, o, n]) => [S.copies.find((x) => x.b === b && x.o === o), n]);
          for (const [c, n] of target) { c.b = id; c.o = n; }
        }
        if (S.copies.some((c) => old.includes(c.b))) throw new Error('copies would be left without a bundle');
        for (const o of old) { S.dead.add(S.bundles.get(o).path); S.bundles.delete(o); }
        return id;
      } catch (e) { S.copies = before; throw e; }
    },
    async bundleRows(ids) { return S.copies.filter((c) => ids.includes(c.b)).map((c) => [c.b, c.o, c.l]).sort((a, b) => a[0] - b[0] || a[1] - b[1]); },
    async copiesPage(store, after, limit, at) {
      const keys = [...new Set(S.copies.filter((c) => c.s === store).map((c) => c.k))].filter((k) => cmpKey(k, after) > 0).sort(cmpKey).slice(0, limit);
      return { scanned: keys.length, last: keys.at(-1), rows: keys.map((k) => newest(store, k, ms(at))).filter(Boolean).map(view) };
    },
    async copyOfUser(store, uid, at) { const c = S.copies.filter((x) => x.s === store && x.u === uid && !x.p && ms(x.t) <= ms(at)).sort((a, b) => ms(b.t) - ms(a.t))[0]; return c ? view(c) : null; },
    async prunePlan({ universe, allDays, dailyDays, minShare, limit, now, due }) {
      const N = ms(now);
      const ids = [...S.bundles.values()].filter((b) => ms(b.next_check) <= ms(due) && (universe == null || b.universe_id === universe))
        .sort((a, b) => ms(a.next_check) - ms(b.next_check) || a.id - b.id).slice(0, limit).map((b) => b.id);
      const bundles = [];
      for (const id of ids) {
        const drop = S.copies.filter((c) => c.b === id && (c.p ? ms(c.t) < N - 30 * DAY
          : ms(c.t) < N - allDays * DAY && S.copies.some((k) => k.s === c.s && k.k === c.k && !k.p && ms(k.t) > ms(c.t) &&
            (ms(c.t) < N - dailyDays * DAY || ms(k.t) < (Math.floor(ms(c.t) / DAY) + 1) * DAY)))).map((c) => c.o).sort((a, b) => a - b);
        if (drop.length && drop.length >= Math.max(1, S.bundles.get(id).entries * minShare)) bundles.push(plan(id, drop));
        else S.bundles.get(id).next_check = new Date(N + 7 * DAY).toISOString();
      }
      return { checked: ids.length, bundles };
    },
    async forgetFind(uids) {
      const re = new RegExp(`(^|[^0-9])(${uids.join('|')})([^0-9]|$)`), by = new Map();
      for (const c of S.copies) {
        const other = !['PlayerData', 'Mailbox_v1'].includes(S.stores[c.s - 1][1]);
        if (uids.includes(c.u) || (c.x || []).some((x) => uids.includes(x)) || ((c.u == null || other) && re.test(c.k))) by.set(c.b, [...(by.get(c.b) || []), c.o]);
      }
      return [...by].map(([id, drop]) => plan(id, drop.sort((a, b) => a - b)));
    },
    async unusedObjects(minutes) { const used = new Set([...S.bundles.values()].map((b) => b.path)); return [...S.objects.keys()].filter((p) => !used.has(p) && (minutes === 0 || S.dead.has(p))); },
    async clearDead() { for (const p of S.dead) if (!S.objects.has(p)) S.dead.delete(p); },
    async usage() {
      const bytes = [...S.objects.values()].reduce((n, b) => n + b.length, 0);
      return { storage_bytes: bytes + S.extraStorage, db_bytes: S.dbBytes, bundle_bytes: bytes, bundles: S.bundles.size, copies: S.copies.length, down_bytes_month: S.month };
    },
    async takeLock(h) { if (S.lock && S.lock !== h) return false; S.lock = h; return true; },
    async releaseLock(h) { if (S.lock === h) S.lock = null; },
    async getState(u) { return JSON.parse(S.state.get(u) || '{}'); },
    async saveState(u, st) { S.state.set(u, JSON.stringify(st)); },
    async startRun(id, u) { S.runs.push({ run_id: id, universe_id: u, status: 'running' }); return S.runs.length; },
    async finishRun(id, body) { Object.assign(S.runs.find((r) => r.run_id === id && r.status === 'running'), body); },
    async forgottenHashes() { return new Set(S.forgotten); },
    async addForgotten(uids) { for (const u of uids) S.forgotten.add(hashUser(u)); },
    async oldPage(u, ds, after, limit, at) { return newestOld(u, ds, ms(at)).filter((r) => cmpKey(r.k, after) > 0).slice(0, limit).map(({ k, u: uid, v, t, id }) => ({ k, u: uid, v, t, id })); },
    async oldOfUser(u, ds, uid, at) { const r = newestOld(u, ds, ms(at)).find((x) => x.u === uid); return r ? { id: r.id, k: r.k, u: r.u, v: r.v, t: r.t } : null; },
    async oldRows(ids) { return new Map(S.old.filter((r) => ids.includes(r.id)).map((r) => [r.id, r])); },
    async oldCountOf(uid) { return S.old.filter((r) => r.u === uid).length; },
    async oldForget(uid) { const n = S.old.length; S.old = S.old.filter((r) => r.u !== uid); return n - S.old.length; },
  };
}

// A game with data stores. save() makes a new revision and leaves a change mark, like the game's BackupMarks.
export function fakeRoblox(clock, cfg) {
  const stores = new Map(), marks = new Map();
  let rev = 0;
  const r = {
    stats: { tooMany: 0 }, reads: 0, lists: 0, onRead: null, erase: [], stores,
    save(ds, key, value, { users, attributes, mark = true } = {}) {
      if (!stores.has(ds)) stores.set(ds, new Map());
      rev++;
      stores.get(ds).set(key, { revisionId: `REV.${String(rev).padStart(8, '0')}`, revisionCreateTime: new Date(clock.now).toISOString(), state: 'ACTIVE', value, users, attributes });
      const code = mark && Object.entries(cfg.markCodes).find(([, l]) => l[0][0] === ds);
      if (code) {
        const h = Math.floor(clock.now / 3600e3);
        if (!marks.has(h)) marks.set(h, new Set());
        marks.get(h).add(code[0] + key.slice(code[1][0][1].length));
      }
    },
    async listPage(u, ds, token = '') {
      r.lists++;
      if (!stores.has(ds)) return null;
      const keys = [...stores.get(ds).keys()].sort(), at = Number(token || 0), size = r.pageSize || 256;
      return { keys: keys.slice(at, at + size), next: at + size < keys.length ? String(at + size) : '' };
    },
    async getEntry(u, ds, key) {
      r.reads++;
      await null;
      r.onRead?.(ds, key);
      if (ds === cfg.changeTracking.store) {
        if (key === cfg.changeTracking.eraseKey) return { value: { list: r.erase.map((x) => ({ u: x })) } };
        const [, slot, shard] = key.match(/^h(\d+)_(\d+)$/).map(Number);
        for (const [h, set] of marks) if (h % cfg.changeTracking.ringHours === slot && shard === 0 && clock.now / 3600e3 - h < cfg.changeTracking.ringHours) return { value: { h, k: [...set] } };
        return null;
      }
      return structuredClone(stores.get(ds)?.get(key) ?? null);
    },
  };
  return r;
}
