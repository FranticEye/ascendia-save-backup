// Small shared helpers. No npm packages.
import { createHash } from 'node:crypto';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const log = (...a) => { if (!process.env.BACKUP_QUIET) console.log(new Date().toISOString().slice(11, 19), ...a); };
export const sha256 = (b) => createHash('sha256').update(b).digest('hex');
export const hashUser = (id) => sha256(`ascendia-user:${id}`);
export const isProfile = (v) => !!v && typeof v === 'object' && 'Data' in v && 'MetaData' in v;
export const GB = 1e9;
export const gb = (n) => (n / GB).toFixed(2) + ' GB';
// Logs on GitHub are public: no player ids there.
export const maskKey = (k) => (process.env.CI ? String(k).replace(/\d{4,}/g, '<id>') : String(k));
export const maskText = (s) => (process.env.CI ? String(s).replace(/\d{6,}/g, '<id>') : String(s));
// Same order as the database's collate "C".
export const cmpKey = (a, b) => (a === b ? 0 : Buffer.compare(Buffer.from(a), Buffer.from(b)));

export function userIdsOf(key, entry) {
  const ids = [];
  for (const u of entry?.users || []) {
    const m = String(u).match(/(\d+)\s*$/);
    if (m) ids.push(Number(m[1]));
  }
  const m = key.match(/^Player_\$?(\d+)/);
  if (m && !ids.length) ids.push(Number(m[1]));
  return [...new Set(ids)];
}

// Keys like a TradeLog "<a>_<b>_<time>" hold user ids: whole numbers only, so 123 never matches 51123456.
export const idInKey = (uid) => new RegExp(`(^|[^0-9])${uid}([^0-9]|$)`);
export function keyHasForgottenId(key, forgotten) {
  if (!forgotten.size) return false;
  for (const m of String(key).match(/\d{3,}/g) || []) if (forgotten.has(hashUser(Number(m)))) return true;
  return false;
}

export function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

export async function pool(items, n, fn) {
  let i = 0;
  let failed = null;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length && !failed) {
      const idx = i++;
      try { await fn(items[idx], idx); } catch (e) { failed ||= e; }
    }
  }));
  if (failed) throw failed;
}

export const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

// Spreads requests evenly and slows down when the other side says "too many".
export class Limiter {
  constructor(perMinute) { this.max = perMinute; this.rate = perMinute; this.next = 0; this.lastCut = 0; this.lastRise = 0; this.cuts = 0; }
  async wait() {
    const now = Date.now();
    if (this.rate < this.max && now - Math.max(this.lastCut, this.lastRise) > 20000) {
      this.rate = Math.min(this.max, this.rate * 1.15); this.lastRise = now;
    }
    const t = Math.max(now, this.next);
    this.next = t + 60000 / this.rate;
    if (t > now) await sleep(t - now);
  }
  tooMany(retryAfterMs = 0) {
    const now = Date.now();
    if (now - this.lastCut > 5000) { // many requests fail together: that is one signal, not fifty
      this.rate = Math.max(Math.min(60, this.max), this.rate * 0.6); this.lastCut = now; this.cuts++;
    }
    this.next = Math.max(this.next, now + Math.min(60000, Math.max(retryAfterMs, 2000)));
  }
}
