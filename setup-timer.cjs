// Puts GITHUB_DISPATCH_TOKEN (from .env) into Supabase Vault and applies timer.sql.
// Needs SUPABASE_DB_PASSWORD in .env and the `pg` package (npm i pg). Never prints the token.
// Usage: node setup-timer.cjs            (apply + store token)
//        node setup-timer.cjs --test     (also start one backup now through the timer)
const fs = require('fs');
const path = require('path');
process.loadEnvFile(path.join(__dirname, '.env'));
const { Client } = require('pg');

(async () => {
  const tok = process.env.GITHUB_DISPATCH_TOKEN;
  if (!tok || !/^github_pat_\w{20,}$/.test(tok)) throw new Error('GITHUB_DISPATCH_TOKEN missing or not a fine-grained token (github_pat_...)');
  const ref = new URL(process.env.SUPABASE_URL).hostname.split('.')[0];
  const db = new Client({ host: `db.${ref}.supabase.co`, port: 5432, user: 'postgres', password: process.env.SUPABASE_DB_PASSWORD, database: 'postgres', ssl: { rejectUnauthorized: false } });
  await db.connect();
  try {
    await db.query(fs.readFileSync(path.join(__dirname, 'timer.sql'), 'utf8'));
    const have = await db.query("select id from vault.secrets where name = 'github_dispatch_token'");
    if (have.rows.length) await db.query('select vault.update_secret($1, $2)', [have.rows[0].id, tok]);
    else await db.query("select vault.create_secret($1, 'github_dispatch_token', 'Starts the Ascendia backup workflow')", [tok]);
    const jobs = await db.query("select jobname, schedule from cron.job where jobname like 'ascendia-backup%' order by jobname");
    console.log('timer jobs:', jobs.rows.map((j) => `${j.jobname} ${j.schedule}`).join(', '));
    if (process.argv.includes('--test')) {
      const { rows } = await db.query('select backup_ops.kick() as id');
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const res = await db.query('select status_code, error_msg from net._http_response where id = $1', [rows[0].id]);
        if (res.rows.length) { console.log('GitHub answered', res.rows[0].status_code, res.rows[0].error_msg || ''); break; }
      }
    }
  } finally { await db.end(); }
})().catch((e) => { console.error('failed:', e.message); process.exit(1); });
