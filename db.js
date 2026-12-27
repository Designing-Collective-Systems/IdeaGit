// ============================================================
//  IdeaGit — Postgres storage
//  One table, ideagit_nodes: one row per idea version (node), with
//  the participant's self-report stored on the finalized ideas.
//  Connection comes from DATABASE_URL, which the Heroku Postgres
//  add-on sets automatically.
// ============================================================

const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL;
let pool = null;

if (connectionString) {
  // Heroku Postgres requires SSL; skip it only for a local database.
  const isLocal = /localhost|127\.0\.0\.1/.test(connectionString);
  pool = new Pool({
    connectionString,
    ssl: isLocal ? false : { rejectUnauthorized: false },
  });
  pool.on('error', err => console.error('Unexpected Postgres error:', err.message));
}

const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ideagit_nodes (
    participant_id      TEXT        NOT NULL,
    node_id             TEXT        NOT NULL,
    study_condition     TEXT,
    group_id            TEXT,
    parent_id           TEXT,
    type                TEXT,
    tag                 TEXT,
    title               TEXT,
    body                TEXT,
    is_finalized        BOOLEAN     NOT NULL DEFAULT FALSE,
    user_prompt         TEXT,
    ai_response         TEXT,
    extras              JSONB       NOT NULL DEFAULT '[]'::jsonb,
    self_report_ai_use  TEXT,
    created_at          TIMESTAMPTZ,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (participant_id, node_id)
  );
  CREATE INDEX IF NOT EXISTS ideagit_nodes_participant_idx ON ideagit_nodes (participant_id);
`;

const CREATE_SR_SQL = `
  CREATE TABLE IF NOT EXISTS ideagit_selfreports (
    participant_id  TEXT        NOT NULL,
    round           INTEGER     NOT NULL,
    node_id         TEXT        NOT NULL,
    study_condition TEXT,
    answers         JSONB       NOT NULL DEFAULT '{}'::jsonb,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (participant_id, round, node_id)
  );
`;

// Admin selection (which participants raters see), raters, ratings, and cached semantic distances.
const CREATE_ADMIN_SQL = `
  CREATE TABLE IF NOT EXISTS ideagit_settings (key TEXT PRIMARY KEY, value JSONB NOT NULL);
  CREATE TABLE IF NOT EXISTS ideagit_landing (
    participant_id TEXT NOT NULL, page TEXT NOT NULL, study_condition TEXT, opened BOOLEAN NOT NULL DEFAULT FALSE, open_count INT NOT NULL DEFAULT 0,
    first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(), first_opened TIMESTAMPTZ, PRIMARY KEY (participant_id, page));
  CREATE TABLE IF NOT EXISTS ideagit_selection (
    participant_id TEXT PRIMARY KEY, selected_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  CREATE TABLE IF NOT EXISTS ideagit_raters (
    name TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), last_active TIMESTAMPTZ NOT NULL DEFAULT NOW());
  CREATE TABLE IF NOT EXISTS ideagit_ratings (
    rater TEXT NOT NULL, measure TEXT NOT NULL, item_key TEXT NOT NULL, value TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (rater, measure, item_key));
  CREATE TABLE IF NOT EXISTS ideagit_distances (
    kind TEXT NOT NULL, item_key TEXT NOT NULL, distance DOUBLE PRECISION NOT NULL, PRIMARY KEY (kind, item_key));
`;

// Rating accounts, the random 20% sample, and the round (phase) of each rating
const CREATE_RATING_SQL = `
  CREATE TABLE IF NOT EXISTS ideagit_rater_users (
    username TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  CREATE TABLE IF NOT EXISTS ideagit_rating_sample (
    idea_key TEXT PRIMARY KEY, cond TEXT NOT NULL, drawn_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  ALTER TABLE ideagit_ratings ADD COLUMN IF NOT EXISTS phase TEXT NOT NULL DEFAULT 'main';   -- 'calibration' = first 20%, 'main' = all ideas
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
                    WHERE i.indrelid = 'ideagit_ratings'::regclass AND i.indisprimary AND a.attname = 'phase') THEN
      ALTER TABLE ideagit_ratings DROP CONSTRAINT ideagit_ratings_pkey;
      ALTER TABLE ideagit_ratings ADD PRIMARY KEY (rater, measure, item_key, phase);
    END IF;
  END $$;
`;

const UPSERT_SQL = `
  INSERT INTO ideagit_nodes (
    participant_id, node_id, study_condition, group_id, parent_id, type, tag,
    title, body, is_finalized, user_prompt, ai_response, extras,
    self_report_ai_use, created_at, updated_at, influenced_by
  ) VALUES (
    $1, $2, $3, $4, $5, $6, $7,
    $8, $9, $10, $11, $12, $13::jsonb,
    $14,
    CASE WHEN $15::double precision IS NULL THEN NULL
         ELSE to_timestamp($15::double precision / 1000.0) END,
    NOW(),
    $16::jsonb
  )
  ON CONFLICT (participant_id, node_id) DO UPDATE SET
    study_condition    = EXCLUDED.study_condition,
    group_id           = EXCLUDED.group_id,
    parent_id          = EXCLUDED.parent_id,
    type               = EXCLUDED.type,
    tag                = EXCLUDED.tag,
    title              = EXCLUDED.title,
    body               = EXCLUDED.body,
    is_finalized       = EXCLUDED.is_finalized,
    user_prompt        = EXCLUDED.user_prompt,
    ai_response        = EXCLUDED.ai_response,
    extras             = EXCLUDED.extras,
    self_report_ai_use = EXCLUDED.self_report_ai_use,
    influenced_by      = EXCLUDED.influenced_by,
    updated_at         = NOW()
`;

function dbConfigured() { return pool !== null; }

async function initDb() {
  if (!pool) {
    console.warn('DATABASE_URL is not set - participant data will NOT be saved.');
    return;
  }
  await pool.query(CREATE_TABLE_SQL);
  await pool.query('ALTER TABLE ideagit_nodes ADD COLUMN IF NOT EXISTS influenced_by JSONB');   // other ideas that influenced a finalized idea
  await pool.query(CREATE_SR_SQL);
  await pool.query(CREATE_ADMIN_SQL);
  await pool.query(CREATE_RATING_SQL);
  console.log('Postgres ready (table ideagit_nodes).');
}

// Insert or update every node in one transaction (all saved, or none).
async function saveNodes(participantId, condition, nodes) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const n of nodes) {
      await client.query(UPSERT_SQL, [
        participantId,
        String(n.node_id),
        condition == null ? null : String(condition),
        n.group_id == null ? null : String(n.group_id),
        n.parent_id == null ? null : String(n.parent_id),
        n.type == null ? null : String(n.type),
        n.tag == null ? null : String(n.tag),
        String(n.title ?? ''),
        String(n.body ?? ''),
        n.is_finalized === true,
        String(n.user_prompt ?? ''),
        String(n.ai_response ?? ''),
        JSON.stringify(Array.isArray(n.extras) ? n.extras : []),
        String(n.self_report_ai_use ?? ''),
        Number.isFinite(n.created_at_ms) ? n.created_at_ms : null,
        Array.isArray(n.influenced_by) ? JSON.stringify(n.influenced_by) : null,
      ]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Structured self-reports: round 1 = original, round 2 = repeat. One row per (participant, round, idea).
async function saveSelfReports(participantId, condition, round, reports) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const r of reports) {
      await client.query(
        `INSERT INTO ideagit_selfreports (participant_id, round, node_id, study_condition, answers, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,NOW())
         ON CONFLICT (participant_id, round, node_id) DO UPDATE SET
           study_condition = EXCLUDED.study_condition, answers = EXCLUDED.answers, updated_at = NOW()`,
        [participantId, round, String(r.node_id), condition == null ? null : String(condition), JSON.stringify(r.answers || {})]);
    }
    await client.query('COMMIT');
  } catch (err) { await client.query('ROLLBACK'); throw err; }
  finally { client.release(); }
}

// Read-only helpers for the /view page: which (condition, participant) pairs exist, and one participant's nodes.
async function listParticipants() {
  const r = await pool.query(
    `SELECT study_condition AS condition, participant_id, COUNT(*)::int AS n,
            COUNT(*) FILTER (WHERE is_finalized AND NOT COALESCE(extras, '[]'::jsonb) @> '[{"type":"discarded"}]'::jsonb)::int AS finalized
       FROM ideagit_nodes GROUP BY study_condition, participant_id ORDER BY study_condition, participant_id`);
  return r.rows;
}
// Permanently removes everything stored for the given participants (ideas, self-reports, landing logs, selection,
// and the ratings / cached distances of their ideas). Returns how many idea versions were deleted.
async function deleteParticipants(pids) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const n = (await c.query('DELETE FROM ideagit_nodes WHERE participant_id = ANY($1::text[])', [pids])).rowCount;
    await c.query('DELETE FROM ideagit_selfreports WHERE participant_id = ANY($1::text[])', [pids]);
    await c.query('DELETE FROM ideagit_landing WHERE participant_id = ANY($1::text[])', [pids]);
    await c.query('DELETE FROM ideagit_selection WHERE participant_id = ANY($1::text[])', [pids]);
    for (const p of pids) {
      await c.query("DELETE FROM ideagit_ratings WHERE left(item_key, length($1) + 1) = $1 || '|'", [p]);
      await c.query("DELETE FROM ideagit_distances WHERE left(item_key, length($1) + 1) = $1 || '|'", [p]);
    }
    await c.query('COMMIT'); return n;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
async function getParticipantNodes(conditions, participantId) {
  // conditions: array of raw study_condition values (null / '' = no condition recorded)
  const vals = conditions.filter(c => c !== null && c !== '');
  const wantNull = conditions.some(c => c === null || c === '');
  const r = await pool.query(
    `SELECT node_id, group_id, parent_id, type, tag, title, body, is_finalized, user_prompt, ai_response,
            extras, self_report_ai_use, influenced_by, (EXTRACT(EPOCH FROM created_at) * 1000)::double precision AS created_ms
       FROM ideagit_nodes
      WHERE participant_id = $1 AND (study_condition = ANY($2::text[]) OR ($3::boolean AND study_condition IS NULL))
      ORDER BY created_at NULLS LAST, node_id`,
    [participantId, vals, wantNull]);
  return r.rows;
}

async function getSelfReports(participantId) {
  const r = await pool.query(
    `SELECT round, node_id, answers FROM ideagit_selfreports WHERE participant_id = $1`, [participantId]);
  return r.rows;
}

// Study switches set from the admin page (e.g. allowSkip). Missing keys fall back to the defaults.
const SETTING_DEFAULTS = { allowSkip: true };
async function getSettings() {
  const out = { ...SETTING_DEFAULTS };
  try { (await pool.query('SELECT key, value FROM ideagit_settings')).rows.forEach(r => { if (r.key in SETTING_DEFAULTS) out[r.key] = r.value; }); } catch (e) {}
  return out;
}
async function setSettings(obj) {
  for (const k of Object.keys(SETTING_DEFAULTS)) if (k in obj)
    await pool.query('INSERT INTO ideagit_settings (key, value) VALUES ($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [k, JSON.stringify(!!obj[k])]);
}
// Landing pages: a row means the page was shown; opened = the participant clicked "How will this help our research"
async function saveLanding(pid, condition, page, opened) {
  await pool.query(
    `INSERT INTO ideagit_landing (participant_id, page, study_condition, opened, open_count, first_opened)
     VALUES ($1,$2,$3,$4,$5, CASE WHEN $4 THEN NOW() END)
     ON CONFLICT (participant_id, page) DO UPDATE SET
       opened = ideagit_landing.opened OR EXCLUDED.opened,
       open_count = ideagit_landing.open_count + EXCLUDED.open_count,
       first_opened = COALESCE(ideagit_landing.first_opened, EXCLUDED.first_opened)`,
    [pid, page, condition == null ? null : String(condition), !!opened, opened ? 1 : 0]);
}
async function getLandingFor(pids) {
  return (await pool.query('SELECT participant_id, page, opened, open_count FROM ideagit_landing WHERE participant_id = ANY($1::text[])', [pids])).rows;
}
async function getSelection() { return (await pool.query('SELECT participant_id FROM ideagit_selection ORDER BY participant_id')).rows.map(r => r.participant_id); }
async function setSelection(pids) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); await c.query('DELETE FROM ideagit_selection');
    for (const p of pids) await c.query('INSERT INTO ideagit_selection (participant_id) VALUES ($1)', [String(p)]);
    await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
async function getNodesFor(pids) {
  return (await pool.query(
    `SELECT participant_id, study_condition, node_id, group_id, parent_id, type, tag, title, body, is_finalized, extras, user_prompt, ai_response, influenced_by,
            (EXTRACT(EPOCH FROM created_at) * 1000)::double precision AS created_ms
       FROM ideagit_nodes WHERE participant_id = ANY($1::text[]) ORDER BY participant_id, created_at NULLS LAST, node_id`, [pids])).rows;
}
async function getSelfReportsFor(pids) {
  return (await pool.query(`SELECT participant_id, round, node_id, answers FROM ideagit_selfreports WHERE participant_id = ANY($1::text[])`, [pids])).rows;
}
async function listRaters() { return (await pool.query('SELECT name FROM ideagit_raters ORDER BY last_active DESC')).rows.map(r => r.name); }
async function touchRater(name) {
  await pool.query(`INSERT INTO ideagit_raters (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET last_active = NOW()`, [name]);
}
async function getRatings(rater, phase) {
  const w = [], p = [];
  if (rater) { p.push(rater); w.push('rater = $' + p.length); }
  if (phase) { p.push(phase); w.push('phase = $' + p.length); }
  return (await pool.query('SELECT rater, measure, item_key, value, phase FROM ideagit_ratings' + (w.length ? ' WHERE ' + w.join(' AND ') : ''), p)).rows;
}
async function saveRating(rater, measure, key, value, phase) {
  await pool.query(`INSERT INTO ideagit_ratings (rater, measure, item_key, value, phase) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (rater, measure, item_key, phase) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [rater, measure, key, value, phase || 'main']);
  await touchRater(rater);
}
// generic switches for the rating process (active raters, round 2 on/off, ticked Condition C teams)
async function getCfg(key, def) {
  const r = await pool.query('SELECT value FROM ideagit_settings WHERE key = $1', [key]); return r.rows.length ? r.rows[0].value : def;
}
async function setCfg(key, value) {
  await pool.query('INSERT INTO ideagit_settings (key, value) VALUES ($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, JSON.stringify(value)]);
}
const query = (text, params) => pool.query(text, params);
async function getDistances() { return (await pool.query('SELECT kind, item_key, distance FROM ideagit_distances')).rows; }
async function saveDistances(rows) {
  const c = await pool.connect();
  try { await c.query('BEGIN');
    for (const r of rows) await c.query(`INSERT INTO ideagit_distances (kind, item_key, distance) VALUES ($1,$2,$3)
      ON CONFLICT (kind, item_key) DO UPDATE SET distance = EXCLUDED.distance`, [r.kind, r.key, r.distance]);
    await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

module.exports = { query, getCfg, setCfg, deleteParticipants, saveLanding, getLandingFor, getSettings, setSettings, SETTING_DEFAULTS, getSelection, setSelection, getNodesFor, getSelfReportsFor, listRaters, touchRater, getRatings, saveRating, getDistances, saveDistances, getSelfReports, initDb, saveNodes, saveSelfReports, dbConfigured, listParticipants, getParticipantNodes };
