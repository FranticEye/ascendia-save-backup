// The checks, written against the engine's outside edges: they run with the in-memory database (offline.mjs) and
// with the real one under a made-up universe (real-db.mjs).
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { exportUniverse, prune, forget, copiesAt, copyOfUser, loadCopies, guardLevel } from '../lib/engine.mjs';
import { unpackMember } from '../lib/bundle.mjs';
import { fakeRoblox } from './fake.mjs';

const HOUR = 3600e3, DAY = 24 * HOUR;
export const testConfig = (base) => ({ ...base, dataStores: ['PlayerData', 'Guilds_v1', 'TradeLog'], bundleBytes: 3000, readWorkers: 8, readChunk: 50,
  listBatchPages: 2, sweepKeysPerRun: 5, walkPagesPerRun: 3 });

export async function runSuite({ makeDb, base, U, only }) {
  const results = [];
  const test = async (name, fn) => {
    if (only && !only.test(name)) return;
    const t0 = Date.now();
    try { await fn(); results.push([true, name]); console.log(`ok    ${name} (${Date.now() - t0} ms)`); }
    catch (e) { results.push([false, name]); console.log(`FAIL  ${name}\n      ${e.stack.split('\n').slice(0, 4).join('\n      ')}`); }
  };
  let universe = U;
  // `players` saves, a guild and a trade; nothing exported yet.
  const world = async (players = 60, over = {}) => {
    const cfg = { ...testConfig(base), ...over }, clock = { now: Date.UTC(2026, 0, 10, 9, 30) }, u = universe++;
    const db = await makeDb(u), rbx = fakeRoblox(clock, cfg);
    rbx.pageSize = 7;
    const pay = (i, v) => ({ Data: { coins: i, v, name: `héllo ${i}`, junk: Array.from({ length: 20 }, (_, j) => `${i}-${j}-${(i * 7919 * (j + 1)) % 9973}`) }, MetaData: { a: 1 } });
    const put = (i, v, o) => rbx.save('PlayerData', `Player_$${990000000000 + i}`, pay(i, v), { users: [`users/${990000000000 + i}`], attributes: { v }, ...o });
    for (let i = 1; i <= players; i++) put(i, 0, { mark: false });
    rbx.save('Guilds_v1', 'g1', { name: 'one', members: [1, 2] });
    rbx.save('TradeLog', '990000000003_990000000004_99', { gave: 'x' }, { users: ['users/990000000003', 'users/990000000004'], mark: false });
    const now = () => clock.now;
    const run = (o = {}) => exportUniverse({ rbx, db, cfg, u, now, budgetMs: 2 * HOUR, ...o });
    const at = (t = clock.now + HOUR) => new Date(t).toISOString();
    const all = async (ds = 'PlayerData', t) => {
      const list = []; for await (const c of copiesAt({ db, u, ds, at: at(t), page: 9 })) list.push(c);
      const got = await loadCopies(db, list);
      return new Map(list.map((c) => [c.k, got.get(c)]));
    };
    const user = async (i, t) => { const c = await copyOfUser({ db, u, ds: 'PlayerData', uid: 990000000000 + i, at: at(t) }); return c && (await loadCopies(db, [c])).get(c)?.value.Data.v; };
    return { cfg, clock, db, rbx, u, put, run, all, user, now, prune: (o = {}) => prune({ db, cfg, now, universe: u, ...o }) };
  };

  await test('first copy: every save comes back exactly, with users and attributes', async () => {
    const w = await world();
    const r = await w.run();
    assert.equal(r.status, 'ok'); assert.equal(r.fresh, 62); assert.ok(r.written.bundles > 3);
    const got = await w.all();
    assert.equal(got.size, 60);
    for (const [k, e] of w.rbx.stores.get('PlayerData')) {
      const g = got.get(k);
      assert.deepEqual(g.value, e.value); assert.deepEqual(g.users, e.users); assert.deepEqual(g.attributes, e.attributes); assert.equal(g.revision, e.revisionId);
    }
    assert.equal((await w.all('TradeLog')).size, 1);
  });

  await test('second run: only marked changes are read and stored, nothing twice', async () => {
    const w = await world();
    await w.run();
    w.clock.now += 4 * HOUR;
    w.put(7, 1); w.put(8, 1);
    const r = await w.run();
    assert.equal(r.status, 'ok'); assert.equal(r.fresh, 2);
    assert.ok(r.reads <= 2 + 1 + 5 + 2, `read ${r.reads}`); // marks, guild, sweep
    assert.equal(await w.user(7), 1);
    assert.equal(await w.user(7, w.clock.now - HOUR), 0); // as it was
    w.clock.now += 4 * HOUR;
    assert.equal((await w.run()).fresh, 0);
  });

  await test('first copy stops at its time limit and the next runs finish it without re-reading', async () => {
    const w = await world(100);
    w.rbx.onRead = () => { w.clock.now += 60e3; };
    const r1 = await w.run({ budgetMs: 40 * 60e3 });
    assert.equal(r1.status, 'interrupted'); assert.ok(r1.fresh > 20 && r1.fresh < 60);
    w.put(1, 5, { mark: true }); // changes while the first copy is still going
    let reads = r1.reads, last, n = 1;
    do { last = await w.run({ budgetMs: 40 * 60e3 }); reads += last.reads; n++; } while (last.status === 'interrupted' && n < 20);
    assert.equal(last.status, 'ok'); assert.ok(reads < 135, `read ${reads}`);
    assert.equal((await w.all()).size, 100);
    w.rbx.onRead = null;
    await w.run();
    assert.equal(await w.user(1), 5, 'a change made during the first copy is caught afterwards');
  });

  await test('a crash in the middle loses nothing: the next run goes on', async () => {
    const w = await world(80);
    let n = 0;
    w.rbx.onRead = () => { if (++n === 45) { const e = new Error('key revoked'); e.status = 403; throw e; } };
    const r = await w.run();
    assert.equal(r.status, 'failed'); assert.ok(r.fresh > 0);
    w.rbx.onRead = null; w.clock.now += HOUR;
    assert.equal((await w.run()).status, 'ok');
    assert.equal((await w.all()).size, 80);
  });

  await test('entries that could not be read are tried again next run', async () => {
    const w = await world(30);
    w.rbx.onRead = (ds, k) => { if (k === 'Player_$990000000009') throw new Error('Roblox GET -> 500'); };
    assert.equal((await w.run()).status, 'partial');
    assert.equal(await w.user(9), null);
    w.rbx.onRead = null; w.clock.now += 4 * HOUR;
    assert.equal((await w.run()).status, 'ok');
    assert.equal(await w.user(9), 0);
  });

  await test('marks older than the game keeps them: everything is read again', async () => {
    const w = await world(30);
    await w.run();
    w.clock.now += DAY; w.put(3, 1);
    w.clock.now += 10 * DAY;
    const r = await w.run();
    assert.equal(r.fresh, 1); assert.ok(r.reads >= 30); assert.equal(await w.user(3), 1);
  });

  await test('a long catch-up keeps its place between runs', async () => {
    const w = await world(60);
    await w.run();
    for (let h = 0; h < 48; h++) { w.clock.now += HOUR; w.put(1 + h, 2); }
    w.rbx.onRead = (ds) => { if (ds === 'PlayerData') w.clock.now += 60e3; };
    const before = (await w.db.getState(w.u)).marksSince;
    const r = await w.run({ budgetMs: 20 * 60e3 });
    assert.equal(r.status, 'interrupted');
    assert.ok((await w.db.getState(w.u)).marksSince > before);
    for (let i = 0; i < 6; i++) if ((await w.run({ budgetMs: 20 * 60e3 })).status === 'ok') break;
    w.rbx.onRead = null; await w.run();
    for (const i of [1, 20, 48]) assert.equal(await w.user(i), 2);
  });

  await test('changes without a mark are found by the sweep and the new-key walk', async () => {
    const w = await world(20);
    await w.run();
    w.put(4, 9, { mark: false }); w.put(500, 0, { mark: false });
    for (let i = 0; i < 8; i++) { w.clock.now += 4 * HOUR; await w.run(); }
    assert.equal(await w.user(4), 9); assert.equal(await w.user(500), 0);
  });

  await test('prune: all copies 7 days, last of each day to 30, newest always', async () => {
    const w = await world(20);
    const t0 = w.clock.now;
    await w.run();
    for (let d = 0; d < 40; d++) { // three saves a day for player 1, one ever for the rest
      for (let i = 0; i < 3; i++) { w.clock.now += i ? 4 * HOUR : 16 * HOUR; w.put(1, d * 10 + i + 1); await w.run(); }
      await w.prune();
    }
    const copies = async (from, to) => { const seen = new Set(); for (let t = w.clock.now - from * DAY; t > w.clock.now - to * DAY; t -= HOUR) seen.add(await w.user(1, t)); return [...seen].filter((v) => v); };
    assert.ok((await copies(0, 5)).length >= 13, 'recent copies are all there');
    const got = await w.all();
    assert.equal(got.size, 20); assert.equal(got.get('Player_$990000000001').value.Data.v, 393);
    assert.equal(await w.user(2), 0); // saved once, long ago: still there
    assert.ok((await copies(8, 28)).length >= 19, 'daily copies are there');
    assert.ok((await copies(8, 28)).length < 45, 'and thinned');
    const usage = await w.db.usage(w.u);
    assert.ok(usage.copies < 145, `kept ${usage.copies}`);
    assert.ok(t0);
  });

  await test('prune never removes the newest copy, even at the tightest step', async () => {
    const w = await world(25);
    await w.run();
    for (let i = 0; i < 4; i++) { w.clock.now += 4 * HOUR; w.put(2, i + 1); await w.run(); }
    w.clock.now += 60 * DAY;
    const cfg = { ...w.cfg, sizeGuard: { ...w.cfg.sizeGuard, steps: [{ storageGB: 0, databaseGB: 0, allDays: 0, dailyDays: 0, minShare: 0 }] } };
    await prune({ db: w.db, cfg, now: w.now, universe: w.u });
    const got = await w.all();
    assert.equal(got.size, 25); assert.equal(got.get('Player_$990000000002').value.Data.v, 4);
    assert.equal((await w.all('TradeLog')).size, 1);
  });

  await test('an interrupted upload or index step leaves nothing half done', async () => {
    const w = await world(60);
    if (!w.db.S) return; // only the fake can be made to fail
    w.db.S.failUpload = 3;
    assert.equal((await w.run()).status, 'failed');
    w.db.S.failCommit = 2; w.clock.now += HOUR;
    assert.equal((await w.run()).status, 'failed');
    w.clock.now += HOUR;
    assert.equal((await w.run()).status, 'ok');
    assert.equal((await w.all()).size, 60);
    for (let i = 0; i < 5; i++) { w.clock.now += DAY; w.put(1, i + 1); await w.run(); }
    w.db.S.failUpload = 1;
    const erase = () => forget({ db: w.db, cfg: w.cfg, uids: [990000000002], now: w.now });
    await assert.rejects(erase());
    assert.equal((await w.all()).size, 60);
    await erase();
    assert.equal((await w.all()).size, 59);
    assert.deepEqual(await w.db.unusedObjects(360), []);
  });

  await test('forget: the bytes are gone from every file, everyone else is untouched, and they never come back', async () => {
    const w = await world(40);
    await w.run();
    w.clock.now += 4 * HOUR; w.put(3, 1); w.put(5, 1); await w.run();
    const before = await w.all();
    await forget({ db: w.db, cfg: w.cfg, uids: [990000000003], now: w.now });
    assert.equal(await w.user(3), null);
    const got = await w.all();
    assert.equal(got.size, 39);
    for (const [k, v] of got) assert.deepEqual(v, before.get(k));
    assert.equal((await w.all('TradeLog')).size, 0, 'the trade they were in is gone too');
    for (const buf of await w.db.testFiles(w.u)) assert.ok(!gunzipSync(buf).toString().includes('990000000003'));
    w.clock.now += 4 * HOUR; w.put(3, 2);
    assert.equal((await w.run()).fresh, 0);
    assert.equal(await w.user(3), null);
  });

  await test('erase requests from the game are carried out by the export', async () => {
    const w = await world(15);
    await w.run();
    w.rbx.erase = [990000000006]; w.clock.now += 4 * HOUR;
    const r = await w.run();
    assert.equal(r.status, 'ok'); assert.equal(await w.user(6), null); assert.equal((await w.all()).size, 14);
  });

  await test('size guard: thins earlier when nearly full, refuses to add when full', async () => {
    const g = (s, d) => guardLevel(base, { storage_bytes: s * 1e9, db_bytes: d * 1e9 });
    assert.equal(g(10, 1).level, 0); assert.equal(g(71, 1).level, 1); assert.equal(g(10, 5.6).level, 1);
    assert.ok(!g(85, 6).stop); assert.ok(g(93, 1).stop); assert.ok(g(10, 7.1).stop);
    const w = await world(12);
    if (!w.db.S) return;
    await w.run();
    for (let d = 0; d < 6; d++) { w.clock.now += 12 * HOUR; w.put(1, d + 1); await w.run(); }
    const n = w.db.S.copies.length;
    w.clock.now += 2 * DAY;
    await w.prune(); assert.equal(w.db.S.copies.length, n, 'nothing is due yet');
    w.db.S.extraStorage = 81e9;
    await w.prune(); assert.ok(w.db.S.copies.length < n, 'thinned early'); assert.equal((await w.all()).size, 12);
    w.db.S.extraStorage = 95e9; w.put(1, 99);
    const r = await w.run();
    assert.equal(r.status, 'failed'); assert.match(w.db.S.runs.at(-1).note, /SIZE GUARD/); assert.equal(r.fresh, 0);
    w.db.S.extraStorage = 0; w.clock.now += HOUR;
    assert.equal((await w.run()).status, 'ok'); assert.equal(await w.user(1), 99, 'nothing was skipped while it was full');
  });

  await test('the monthly download cap stops rewriting, not dropping', async () => {
    const w = await world(12);
    if (!w.db.S) return;
    await w.run();
    for (let d = 0; d < 6; d++) { w.clock.now += 12 * HOUR; w.put(1, d + 1); await w.run(); }
    w.clock.now += 60 * DAY; w.db.S.month = 200e9;
    const r = await w.prune();
    assert.equal(r.down, 0); assert.ok(r.dropped > 0); assert.equal((await w.all()).size, 12);
  });

  await test('old-table rows are still readable and mix with the new ones', async () => {
    const w = await world(5);
    if (!w.db.addOld) return;
    const v = (n) => ({ Data: { v: n }, MetaData: {} });
    w.db.addOld(w.u, 'PlayerData', 'Player_$990000000001', 990000000001, 'OLD1', '2026-01-05T00:00:00Z', v(-1));
    w.db.addOld(w.u, 'PlayerData', 'Player_$990077777777', 990077777777, 'OLD2', '2026-01-05T00:00:00Z', v(-2));
    await w.run();
    const got = await w.all();
    assert.equal(got.size, 6); assert.equal(got.get('Player_$990000000001').value.Data.v, 0); assert.equal(got.get('Player_$990077777777').value.Data.v, -2);
    assert.equal(await w.user(1, Date.UTC(2026, 0, 6)), -1);
    await forget({ db: w.db, cfg: { ...w.cfg, oldRowsLocked: false }, uids: [990077777777], now: w.now });
    assert.equal((await w.all()).size, 5);
  });

  await test('locked old rows: nothing deletes them, and an erase request is finished once they are unlocked', async () => {
    const w = await world(5);
    if (!w.db.addOld) return;
    w.db.addOld(w.u, 'PlayerData', 'Player_$990077777777', 990077777777, 'OLD', '2026-01-05T00:00:00Z', { Data: { v: 1 }, MetaData: {} });
    await w.run();
    w.rbx.erase = [990077777777]; w.clock.now += 4 * HOUR;
    await w.run(); await w.prune();
    await forget({ db: w.db, cfg: w.cfg, uids: [990077777777], now: w.now });
    assert.equal(w.db.S.old.length, 1);
    w.cfg.oldRowsLocked = false; w.clock.now += 4 * HOUR;
    await w.run();
    assert.equal(w.db.S.old.length, 0);
  });

  await test('a damaged file is never rewritten', async () => {
    const w = await world(12);
    if (!w.db.S) return;
    await w.run();
    w.clock.now += HOUR; w.put(1, 1); await w.run();
    for (const [p, b] of w.db.S.objects) { b[5] ^= 1; w.db.S.objects.set(p, b); }
    const n = w.db.S.copies.length;
    w.clock.now += 60 * DAY;
    await assert.rejects(forget({ db: w.db, cfg: w.cfg, uids: [990000000002], now: w.now }), /checksum/);
    assert.equal(w.db.S.copies.length, n);
  });

  await test('two writers at once are refused', async () => {
    const w = await world(3);
    assert.ok(await w.db.takeLock('someone', 600));
    await assert.rejects(w.run(), /another backup/);
    await w.db.releaseLock('someone');
  });
  assert.ok(unpackMember);
  const bad = results.filter((r) => !r[0]).length;
  console.log(`${results.length - bad} passed, ${bad} failed`);
  return bad;
}
