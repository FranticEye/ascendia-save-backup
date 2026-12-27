// node test/real-db.mjs : the same checks against the real Supabase project, under made-up universe ids (9,000,000,xxx)
// and made-up players. Roblox is faked. Everything it wrote is removed again at the end.
import { readFileSync, existsSync } from 'node:fs';
import { makeSupabase } from '../lib/supabase.mjs';
import { runSuite } from './suite.mjs';
if (existsSync(new URL('../.env', import.meta.url))) process.loadEnvFile(new URL('../.env', import.meta.url));
process.env.BACKUP_QUIET ??= '1';
const base = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
const real = makeSupabase(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY);
const FIRST = 9000000000 + Math.floor(Math.random() * 900) * 1000;
const used = new Set();
const bundlesOf = async (u) => (await real.rest('GET', `/save_bundles?select=id,path,entries&universe_id=eq.${u}&limit=1000`)).data;
const makeDb = async (u) => {
  used.add(u);
  return { ...real,
    ensureBucket: async () => {}, oldForget: async () => 0, oldPage: async () => [], // never touch the old table; made-up universes have nothing in it
    forgottenHashes: async () => new Set(forgot), addForgotten: async (ids) => { for (const i of ids) forgot.add(hash(i)); },
    unusedObjects: async () => [],                                     // leave other people's files alone
    testFiles: async () => { const out = []; for (const b of await bundlesOf(u)) out.push(await real.download(b.path)); return out; },
    usage: async (only) => { const x = await real.usage(); if (only) x.copies = (await bundlesOf(only)).reduce((n, b) => n + b.entries, 0); return x; } };
};
const { hashUser: hash } = await import('../lib/util.mjs');
let forgot = new Set();
const old = await real.oldCount();
await real.ensureBucket();
let bad = 1;
try { bad = await runSuite({ makeDb: (u) => { forgot = new Set(); return makeDb(u); }, base, U: FIRST, only: process.argv[2] && new RegExp(process.argv[2]) }); }
finally {
  let files = 0;
  for (const u of used) {
    const paths = (await bundlesOf(u)).map((b) => b.path);
    await real.rpc('backup_drop_test_universe', { p_universe: u });
    if (paths.length) await real.removeObjects(paths);
    files += paths.length;
  }
  await real.clearDead();
  console.log(`cleaned up: ${files} test files. Old table rows before and after: ${old}, ${await real.oldCount()}`);
}
process.exitCode = bad ? 1 : 0;
