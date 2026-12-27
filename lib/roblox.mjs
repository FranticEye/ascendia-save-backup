// Roblox Open Cloud, data stores v2.
import { Limiter, sleep, maskText } from './util.mjs';

export function makeRoblox(apiKey, cfg, { readsPerMinute } = {}) {
  const reads = new Limiter(readsPerMinute || cfg.readsPerMinute || 150);
  const writes = new Limiter(cfg.writesPerMinute || 60);
  const lists = new Limiter(cfg.listsPerMinute || 200);
  const base = 'https://apis.roblox.com/cloud/v2';
  const enc = encodeURIComponent;
  const storePath = (u, ds, scope) =>
    `/universes/${u}/data-stores/${enc(ds)}` + (scope && scope !== 'global' ? `/scopes/${enc(scope)}` : '');
  const entryId = (key) => enc(key) + (key.includes('@') ? '@latest' : '');
  const stats = { calls: 0, tooMany: 0, bytes: 0 };

  async function call(method, path, { body, limiter, allow404 = false } = {}) {
    let lastErr;
    for (let attempt = 0; attempt < 8; attempt++) {
      await limiter.wait();
      stats.calls++;
      let res, text;
      try {
        res = await fetch(base + path, {
          method,
          headers: { 'x-api-key': apiKey, ...(body ? { 'content-type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(45000),
        });
        text = await res.text();
      } catch (e) {
        lastErr = e;
        if (method === 'POST' || method === 'PATCH') throw e; // a write may have landed: never repeat it blindly
        await sleep(Math.min(30000, 1000 * 2 ** attempt));
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`Roblox ${method} -> ${res.status}`);
        if (res.status === 429) { stats.tooMany++; limiter.tooMany((Number(res.headers.get('retry-after')) || 0) * 1000); }
        else if (method !== 'GET') throw lastErr;
        await sleep(Math.min(30000, 1000 * 2 ** attempt) * (0.5 + Math.random()));
        continue;
      }
      if (res.status === 404 && allow404) return null;
      if (!res.ok) {
        const err = new Error(maskText(`Roblox ${method} ${decodeURIComponent(path.split('?')[0])} -> ${res.status}: ${text.slice(0, 300)}`));
        err.status = res.status;
        throw err;
      }
      stats.bytes += text.length;
      return text ? JSON.parse(text) : null;
    }
    throw lastErr || new Error('Roblox request failed');
  }

  return {
    stats, reads,
    // One page of keys: {keys, next} ('' at the end), or null if the data store doesn't exist.
    async listPage(u, ds, token = '', scope = 'global') {
      const q = `?maxPageSize=256${token ? `&pageToken=${enc(token)}` : ''}`;
      const r = await call('GET', `${storePath(u, ds, scope)}/entries${q}`, { limiter: lists, allow404: true });
      if (!r) return null;
      // The unscoped list returns ids as "<scope>/<key>" (e.g. "global/Player_$1"): keep the key.
      const keys = (r.dataStoreEntries || []).map((e) => {
        const id = String(e.id);
        const slash = id.indexOf('/');
        return scope === 'global' && slash >= 0 && id.slice(0, slash) === 'global' ? id.slice(slash + 1) : id;
      });
      return { keys, next: r.nextPageToken || '' };
    },
    getEntry(u, ds, key, scope = 'global') {
      return call('GET', `${storePath(u, ds, scope)}/entries/${entryId(key)}`, { limiter: reads, allow404: true });
    },
    // One exact revision of an entry (for checking a stored copy against Roblox).
    getRevision(u, ds, key, revision, scope = 'global') {
      return call('GET', `${storePath(u, ds, scope)}/entries/${enc(key)}@${enc(revision)}`, { limiter: reads, allow404: true });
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

// Players online in the universe right now (public games API). 0 if it can't be read: the backup then
// runs at its base rate, which is always inside Roblox's budget.
export async function playersOnline(u) {
  try {
    const res = await fetch(`https://games.roblox.com/v1/games?universeIds=${u}`, { signal: AbortSignal.timeout(10000) });
    const n = Number((await res.json())?.data?.[0]?.playing);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch { return 0; }
}
