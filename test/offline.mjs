// node test/offline.mjs : all checks against in-memory fakes. No network, no keys, a few seconds.
import { readFileSync } from 'node:fs';
import { fakeDb } from './fake.mjs';
import { runSuite } from './suite.mjs';
process.env.BACKUP_QUIET ??= '1';
if (process.env.BACKUP_QUIET === '0') delete process.env.BACKUP_QUIET;
const base = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
const makeDb = () => { const db = fakeDb(); db.testFiles = async () => [...db.S.objects.values()]; return db; };
process.exitCode = (await runSuite({ makeDb, base, U: 9000000001, only: process.argv[2] && new RegExp(process.argv[2]) })) ? 1 : 0;
