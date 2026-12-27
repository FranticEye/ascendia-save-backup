// Everything the tool asks of Supabase: the index (PostgREST) and the bundle files (Storage).
// test/fake.mjs has the same methods in memory.
import { sleep, hashUser } from './util.mjs';

export const BUCKET = 'save-bundles';

export function makeSupabase(rawUrl, key) {
  const root = rawUrl.trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
  const auth = key.startsWith('sb_') ? { apikey: key } : { apikey: key, authorization: `Bearer ${key}` };
  const enc = encodeURIComponent;
  let down = 0; // bytes fetched from Storage since the last report

  async function send(method, path, { body, raw, headers = {}, ok404 = false, binary = false, tries = 6 } = {}) {
    let last;
    for (let attempt = 0; attempt < tries; attempt++) {
      if (attempt) await sleep(1500 * 2 ** (attempt - 1));
      let res;
      try {
        res = await fetch(root + path, {
          method, headers: { ...auth, ...headers }, signal: AbortSignal.timeout(120000),
          body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
        });
        if (res.ok) {
          if (binary) return { data: Buffer.from(await res.arrayBuffer()), headers: res.headers, status: res.status };
          const text = await res.text();
          return { data: text ? JSON.parse(text) : null, headers: res.headers, status: res.status };
        }
        const text = await res.text();
        last = new Error(`Supabase ${method} ${path.split('?')[0].replace(/\d{5,}/g, '#')} -> ${res.status}: ${text.slice(0, 300)}`);
        last.status = res.status;
        if (ok404 && (res.status === 404 || /not.?found/i.test(text))) return { data: null, headers: res.headers, status: 404 };
      } catch (e) { last = e; continue; }
      if (last.status < 500 && last.status !== 429 && last.status !== 408) throw last;
    }
    throw last;
  }
  const json = { 'content-type': 'application/json' };
  const rest = (method, path, { body, prefer } = {}) =>
    send(method, '/rest/v1' + path, { body, headers: { ...json, ...(prefer ? { prefer } : {}) } });
  const rpc = async (fn, body = {}, tries) => (await send('POST', `/rest/v1/rpc/${fn}`, { body, headers: json, tries })).data;
  async function selectAll(path, pageSize = 1000) {
    const rows = [];
    for (let offset = 0; ; offset += pageSize) {
      const { data } = await rest('GET', `${path}${path.includes('?') ? '&' : '?'}limit=${pageSize}&offset=${offset}`);
      rows.push(...data);
      if (data.length < pageSize) return rows;
    }
  }
  const objectPath = (p) => `/storage/v1/object/${BUCKET}/${p.split('/').map(enc).join('/')}`;

  return {
    rest, rpc,
    // ----- bundle files -----
    async ensureBucket() {
      const { status } = await send('GET', `/storage/v1/bucket/${BUCKET}`, { ok404: true });
      if (status !== 404) return false;
      await send('POST', '/storage/v1/bucket', { headers: json, body: { id: BUCKET, name: BUCKET, public: false } });
      return true;
    },
    bucketInfo: async () => (await send('GET', `/storage/v1/bucket/${BUCKET}`, { ok404: true })).data,
    async upload(path, buf) {
      await send('POST', objectPath(path), { raw: buf, headers: { 'content-type': 'application/gzip', 'cache-control': 'no-store', 'x-upsert': 'true' } });
    },
    async download(path) {
      const { data, status } = await send('GET', objectPath(path), { binary: true, ok404: true });
      if (status === 404) return null;
      down += data.length;
      return data;
    },
    async range(path, offset, length) {
      const { data, status } = await send('GET', objectPath(path), { binary: true, ok404: true, headers: { range: `bytes=${offset}-${offset + length - 1}` } });
      if (status === 404) return null;
      down += data.length;
      return status === 206 ? data : data.subarray(offset, offset + length); // 200: it sent the whole file
    },
    async removeObjects(paths) {
      for (let i = 0; i < paths.length; i += 100) {
        await send('DELETE', `/storage/v1/object/${BUCKET}`, { headers: json, body: { prefixes: paths.slice(i, i + 100) } });
      }
    },
    async reportDownloads() { const n = down; down = 0; return rpc('backup_add_download', { p_bytes: n }); },

    // ----- index -----
    storeId: (u, ds) => rpc('backup_store_id', { p_universe: u, p_datastore: ds }),
    async known(storeId, keys) {
      const out = await rpc('backup_known', { p_store: storeId, p_keys: keys });
      return new Map(Object.entries(out).map(([k, [rev, at]]) => [k, { rev, at: Date.parse(at) }]));
    },
    commitBundle: (bundle, rows) => rpc('backup_commit_bundle', { p_bundle: bundle, p_rows: rows }),
    swapBundles: (old, drop, fresh, moves, keepNewest) =>
      rpc('backup_swap_bundles', { p_old: old, p_drop: drop, p_new: fresh, p_moves: moves, p_keep_newest: keepNewest }),
    bundleRows: (ids) => rpc('backup_bundle_rows', { p_ids: ids }),
    copiesPage: (storeId, after, limit, at) => rpc('backup_copies_page', { p_store: storeId, p_after: after, p_limit: limit, p_at: at }),
    copyOfUser: (storeId, uid, at) => rpc('backup_copy_of_user', { p_store: storeId, p_user: uid, p_at: at }),
    prunePlan: (o) => rpc('backup_prune_plan', { p_universe: o.universe ?? null, p_all_days: o.allDays, p_daily_days: o.dailyDays,
      p_min_share: o.minShare, p_limit: o.limit, p_now: o.now, p_due: o.due }),
    forgetFind: (uids) => rpc('backup_forget_find', { p_users: uids }),
    unusedObjects: (minutes) => rpc('backup_unused_objects', { p_min_age_minutes: minutes }),
    clearDead: () => rpc('backup_clear_dead'),
    usage: () => rpc('backup_usage'),
    takeLock: (holder, seconds) => rpc('backup_take_lock', { p_holder: holder, p_seconds: seconds }),
    releaseLock: (holder) => rpc('backup_release_lock', { p_holder: holder }),

    // ----- state and runs -----
    async getState(u) { return (await rest('GET', `/backup_state?select=state&universe_id=eq.${u}`)).data[0]?.state || {}; },
    async saveState(u, state) {
      await rest('POST', '/backup_state?on_conflict=universe_id', { body: { universe_id: u, state, updated_at: new Date().toISOString() }, prefer: 'resolution=merge-duplicates,return=minimal' });
    },
    async startRun(runId, u) {
      await rest('PATCH', `/backup_runs?universe_id=eq.${u}&status=eq.running`, { body: { status: 'interrupted', note: 'stopped without finishing (job killed)' }, prefer: 'return=minimal' });
      return (await rest('POST', '/backup_runs', { body: { run_id: runId, universe_id: u }, prefer: 'return=representation' })).data[0].run_no;
    },
    async finishRun(runId, body) { await rest('PATCH', `/backup_runs?run_id=eq.${enc(runId)}`, { body, prefer: 'return=minimal' }); },
    lastRuns: async (n = 10) => (await rest('GET', `/backup_runs?select=*&order=started_at.desc&limit=${n}`)).data,
    lastGood: async (u) => (await rest('GET', `/backup_runs?select=started_at&universe_id=eq.${u}&status=in.(ok,partial)&order=started_at.desc&limit=1`)).data[0]?.started_at || null,
    async forgottenHashes() { return new Set((await selectAll('/forgotten_users?select=user_hash&order=user_hash')).map((r) => r.user_hash)); },
    async addForgotten(uids) {
      await rest('POST', '/forgotten_users?on_conflict=user_hash', { body: uids.map((id) => ({ user_hash: hashUser(id) })), prefer: 'resolution=ignore-duplicates,return=minimal' });
    },

    // ----- the old table: read for restores, rows removed only by forget -----
    oldPage: (u, ds, after, limit, at) => rpc('backup_old_page', { p_universe: u, p_datastore: ds, p_after: after, p_limit: limit, p_at: at }).catch((e) => {
      if (/PGRST202/.test(e.message)) throw new Error('the old table cannot be read in bulk until old-rows.sql has been run. To use only the new copies: --new-only');
      throw e;
    }),
    async oldOfUser(u, ds, uid, at) {
      return (await rest('GET', `/save_backups?select=id,k:entry_key,u:user_id,v:revision_id,t:captured_at&universe_id=eq.${u}&datastore=eq.${enc(ds)}` +
        `&user_id=eq.${uid}&captured_at=lte.${enc(at)}&run_id=not.like.pre-restore*&order=captured_at.desc&limit=1`)).data[0] || null;
    },
    async oldRows(ids) {
      const out = new Map();
      for (let i = 0; i < ids.length; i += 50) {
        const { data } = await rest('GET', `/save_backups?select=id,users,attributes,data_gz&id=in.(${ids.slice(i, i + 50).join(',')})`);
        for (const r of data) out.set(r.id, r);
      }
      return out;
    },
    async oldCountOf(uid) {
      const n = async (q) => Number((await rest('HEAD', `/save_backups?select=id&${q}`, { prefer: 'count=exact' })).headers.get('content-range')?.split('/')[1] || 0);
      return n(`user_id=eq.${uid}`);
    },
    async oldForget(uid) {
      const n = (h) => Number(h.get('content-range')?.split('/')[1] || 0);
      const a = await rest('DELETE', `/save_backups?user_id=eq.${uid}`, { prefer: 'return=minimal,count=exact' });
      const b = await rest('DELETE', `/save_backups?user_id=is.null&entry_key=match.${enc(`(^|[^0-9])${uid}([^0-9]|$)`)}`, { prefer: 'return=minimal,count=exact' });
      return n(a.headers) + n(b.headers);
    },
    oldCount: async () => Number((await rest('HEAD', '/save_backups?select=id', { prefer: 'count=exact' })).headers.get('content-range')?.split('/')[1]),
  };
}
