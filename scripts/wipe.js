#!/usr/bin/env node
// Wipes ALL variant-2 data: every participant, idea and answer. The tables stay (empty), and the next
// participant is P0001 again. Only the ideagit2_* tables are touched (variant 1's tables are left alone).
//
//   DATABASE_URL=postgres://...  node scripts/wipe.js            (asks you to type DELETE)
//   DATABASE_URL=postgres://...  node scripts/wipe.js --yes      (no question; for scripts)
//
// On Heroku:  heroku run node scripts/wipe.js -a YOUR-APP      (DATABASE_URL is already set there)
// THIS CANNOT BE UNDONE. Download the CSVs from /admin first.
const { Pool } = require('pg');
const readline = require('readline');

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL is not set.'); process.exit(1); }
const pool = new Pool({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
const TABLES = ['ideagit2_final_answers', 'ideagit2_nodes', 'ideagit2_users'];

(async () => {
  try {
    const host = (() => { try { return new URL(url).host; } catch { return '(database)'; } })();
    const counts = {};
    for (const t of TABLES) {
      try { counts[t] = (await pool.query(`SELECT COUNT(*)::int AS n FROM ${t}`)).rows[0].n; }
      catch (e) { if (e.code === '42P01') counts[t] = null; else throw e; }       // 42P01 = table does not exist yet
    }
    console.log(`Database: ${host}`);
    for (const t of TABLES) console.log(`  ${t.padEnd(26)} ${counts[t] == null ? '(does not exist)' : counts[t] + ' rows'}`);
    if (TABLES.every(t => counts[t] == null)) { console.log('\nNothing to wipe.'); return; }

    if (!process.argv.includes('--yes')) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise(res => rl.question('\nThis permanently deletes ALL of the data above. Type DELETE to continue: ', res));
      rl.close();
      if (answer.trim() !== 'DELETE') { console.log('Cancelled. Nothing was deleted.'); return; }
    }

    const existing = TABLES.filter(t => counts[t] != null);
    await pool.query(`TRUNCATE ${existing.join(', ')} RESTART IDENTITY CASCADE`);   // empties the tables and restarts the participant numbering
    console.log('\n✅ Done. All variant-2 tables are empty and participant numbering restarts at P0001.');
  } catch (e) {
    console.error('\n❌ Could not wipe the database: ' + e.message);
    process.exitCode = 1;
  } finally { await pool.end(); }
})();
