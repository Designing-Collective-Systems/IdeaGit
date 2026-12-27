// ============================================================
//  IdeaForest — Condition C (team ideation) backend
//  Everything for Condition C lives here and in its own tables
//  (ideagit_c_*), so the other conditions are untouched.
//
//  Real-time sync is plain HTTP polling (the page asks for changes
//  every ~1.5 s), which works on Heroku without websockets.
// ============================================================

const { Pool } = require('pg');
const crypto = require('crypto');

const connectionString = process.env.DATABASE_URL;
let pool = null;
if (connectionString) {
  const isLocal = /localhost|127\.0\.0\.1/.test(connectionString);
  pool = new Pool({ connectionString, ssl: isLocal ? false : { rejectUnauthorized: false }, max: 5 });
  pool.on('error', err => console.error('Unexpected Postgres error (teams):', err.message));
}
const q = (text, params) => pool.query(text, params);

const SCHEMA = `
  -- one row per team
  CREATE TABLE IF NOT EXISTS ideagit_c_teams (
    team_code          TEXT        PRIMARY KEY,
    created_by         TEXT        NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at         TIMESTAMPTZ,                       -- when the creator pressed Start
    phase              TEXT        NOT NULL DEFAULT 'lobby',   -- lobby | working | self_report | finished
    done_active        BOOLEAN     NOT NULL DEFAULT FALSE,      -- a "Done with task" request is waiting for approvals
    done_by            TEXT,
    done_round         INT         NOT NULL DEFAULT 0,
    done_requested_at  TIMESTAMPTZ,
    last_decline_by    TEXT,
    last_decline_at    TIMESTAMPTZ,
    done_confirmed_at  TIMESTAMPTZ,                       -- everyone approved
    finished_at        TIMESTAMPTZ                        -- every member finished the questions
  );
  -- one row per participant in a team (also used for presence)
  CREATE TABLE IF NOT EXISTS ideagit_c_members (
    team_code        TEXT        NOT NULL REFERENCES ideagit_c_teams(team_code) ON DELETE CASCADE,
    participant_id   TEXT        NOT NULL,
    joined_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    joined_after_start BOOLEAN   NOT NULL DEFAULT FALSE,
    last_seen        TIMESTAMPTZ NOT NULL DEFAULT now(),
    current_node_id  TEXT,                                -- node this member has selected right now
    done_ok          BOOLEAN     NOT NULL DEFAULT FALSE,  -- approved the current "Done" request
    sr_infl_done     BOOLEAN     NOT NULL DEFAULT FALSE,
    sr_own_done      BOOLEAN     NOT NULL DEFAULT FALSE,
    sr_done_at       TIMESTAMPTZ,
    PRIMARY KEY (team_code, participant_id)
  );
  -- one row per idea version (node); contributors = the PIDs chosen as contributors of that node
  CREATE TABLE IF NOT EXISTS ideagit_c_nodes (
    team_code        TEXT        NOT NULL REFERENCES ideagit_c_teams(team_code) ON DELETE CASCADE,
    node_id          TEXT        NOT NULL,
    group_id         TEXT,
    parent_id        TEXT,
    type             TEXT,
    tag              TEXT,
    title            TEXT,
    body             TEXT,
    is_finalized     BOOLEAN     NOT NULL DEFAULT FALSE,
    user_prompt      TEXT,
    ai_response      TEXT,
    extras           JSONB       NOT NULL DEFAULT '[]'::jsonb,
    created_by       TEXT,                                -- PID of the member who pressed the button
    contributors     JSONB       NOT NULL DEFAULT '[]'::jsonb,   -- PIDs shown on the node's tag
    created_at_ms    BIGINT,
    created_at       TIMESTAMPTZ,
    updated_by       TEXT,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    deleted          BOOLEAN     NOT NULL DEFAULT FALSE,  -- discarded nodes are kept (and hidden)
    deleted_by       TEXT,
    deleted_at       TIMESTAMPTZ,
    PRIMARY KEY (team_code, node_id)
  );
  CREATE INDEX IF NOT EXISTS ideagit_c_nodes_updated ON ideagit_c_nodes (team_code, updated_at);
  -- every edit of a node's contributor tag
  CREATE TABLE IF NOT EXISTS ideagit_c_tag_log (
    id               BIGSERIAL   PRIMARY KEY,
    team_code        TEXT        NOT NULL,
    node_id          TEXT        NOT NULL,
    edited_by        TEXT,
    old_contributors JSONB,
    new_contributors JSONB,
    ts               TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  -- influence step: one row per member x (influenced idea, possible influencing idea)
  CREATE TABLE IF NOT EXISTS ideagit_c_influence (
    team_code        TEXT        NOT NULL,
    node_id          TEXT        NOT NULL,                -- the finalized idea that was influenced
    from_node_id     TEXT        NOT NULL,                -- the finalized idea that may have influenced it
    participant_id   TEXT        NOT NULL,                -- who answered
    checked          BOOLEAN     NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (team_code, node_id, from_node_id, participant_id)
  );
  -- ownership step: one row per member x finalized idea
  CREATE TABLE IF NOT EXISTS ideagit_c_ownership (
    team_code        TEXT        NOT NULL,
    node_id          TEXT        NOT NULL,
    participant_id   TEXT        NOT NULL,
    ownership        SMALLINT,                            -- 1 Not at all ... 5 Completely
    ownership_label  TEXT,
    explanation      TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (team_code, node_id, participant_id)
  );

  -- Condition C v2: teams of two. Team id typed by the participants; participant ids are assigned (T<team>.<n>)
  ALTER TABLE ideagit_c_teams   ADD COLUMN IF NOT EXISTS sr_stage     TEXT NOT NULL DEFAULT 'r1';   -- r1 | reflect | r2 | chg   (inside phase self_report)
  ALTER TABLE ideagit_c_teams   ADD COLUMN IF NOT EXISTS sr_step      INT  NOT NULL DEFAULT 0;      -- current step of a joint stage (reflect / chg)
  ALTER TABLE ideagit_c_teams   ADD COLUMN IF NOT EXISTS sr_chg_count INT  NOT NULL DEFAULT 0;      -- number of changed answers to reflect on
  ALTER TABLE ideagit_c_teams   ADD COLUMN IF NOT EXISTS instructions_done_at TIMESTAMPTZ;           -- both members finished reading the instructions
  ALTER TABLE ideagit_c_members ADD COLUMN IF NOT EXISTS member_no     INT;
  ALTER TABLE ideagit_c_members ADD COLUMN IF NOT EXISTS ready         BOOLEAN NOT NULL DEFAULT FALSE;   -- finished reading the instructions
  ALTER TABLE ideagit_c_members ADD COLUMN IF NOT EXISTS ready_at      TIMESTAMPTZ;
  ALTER TABLE ideagit_c_members ADD COLUMN IF NOT EXISTS sr_r1_done    BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE ideagit_c_members ADD COLUMN IF NOT EXISTS sr_r2_done    BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE ideagit_c_members ADD COLUMN IF NOT EXISTS sr_ack_stage  TEXT;                           -- last "Next" pressed in a joint step
  ALTER TABLE ideagit_c_members ADD COLUMN IF NOT EXISTS sr_ack_step   INT NOT NULL DEFAULT -1;
  -- v3: intro page before the instructions; turn-taking in the reflection steps; details typed in the "who contributed" popups
  ALTER TABLE ideagit_c_teams   ADD COLUMN IF NOT EXISTS sr_turn      INT  NOT NULL DEFAULT 0;      -- inside a reflection step: 0 = first speaker talking, 1 = second speaker talking
  ALTER TABLE ideagit_c_members ADD COLUMN IF NOT EXISTS intro_done   BOOLEAN NOT NULL DEFAULT FALSE;   -- pressed Done on the "introduce yourself" page
  ALTER TABLE ideagit_c_members ADD COLUMN IF NOT EXISTS intro_done_at TIMESTAMPTZ;
  ALTER TABLE ideagit_c_tag_log ADD COLUMN IF NOT EXISTS details TEXT;
  -- the four ratings per member x finalized idea, in two rounds (round 2 is after the joint reflection)
  CREATE TABLE IF NOT EXISTS ideagit_c_selfreport (
    team_code          TEXT        NOT NULL,
    node_id            TEXT        NOT NULL,
    participant_id     TEXT        NOT NULL,
    round              SMALLINT    NOT NULL,
    own                SMALLINT,          -- "belongs to you"            1 Not at all ... 5 Completely
    own_partner        SMALLINT,          -- "belongs to your team member"
    dep                SMALLINT,          -- "depended on the AI"
    effort             SMALLINT,          -- "effort invested"           1 None at all ... 5 As much as I could
    changed_questions  JSONB,             -- round 2 only: which of the four changed since round 1
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (team_code, node_id, participant_id, round)
  );
  -- when each joint step (reflection / change reflection) was shown and left
  CREATE TABLE IF NOT EXISTS ideagit_c_joint_log (
    id         BIGSERIAL   PRIMARY KEY,
    team_code  TEXT        NOT NULL,
    stage      TEXT        NOT NULL,
    step       INT         NOT NULL,
    ts         TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE ideagit_c_joint_log ADD COLUMN IF NOT EXISTS turn   INT;      -- v3: set when a speaker pressed "I am done talking"
  ALTER TABLE ideagit_c_joint_log ADD COLUMN IF NOT EXISTS by_pid TEXT;
`;

async function initTeamsDb() {
  if (!pool) { console.warn('DATABASE_URL is not set — Condition C (teams) is disabled.'); return; }
  await pool.query(SCHEMA);
}

// ── helpers ───────────────────────────────────────────────────
const OWN_LABELS = ['Not at all', 'Slightly', 'Moderately', 'Mostly', 'Completely'];
const EVENT_TYPES = new Set(['finalized', 'unfinalized', 'discarded', 'custom_prompt', 'contributor_details']);   // extras entries that are merged, never overwritten

function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v === undefined ? null : v);
}
function mergeExtras(oldE, newE) {
  const inc = Array.isArray(newE) ? newE : [], old = Array.isArray(oldE) ? oldE : [];
  const seen = new Set(inc.filter(x => x && EVENT_TYPES.has(x.type)).map(canon));
  const keep = old.filter(x => x && EVENT_TYPES.has(x.type) && !seen.has(canon(x)));
  return inc.concat(keep).sort((a, b) => ((a && a.ts) || 0) - ((b && b.ts) || 0));
}
const str = (v, max) => String(v == null ? '' : v).slice(0, max);
const cleanPid = v => (typeof v === 'string' ? v.trim() : '');
const cleanList = v => (Array.isArray(v) ? [...new Set(v.filter(x => typeof x === 'string' && x.trim() && x.length <= 100).map(x => x.trim()))].slice(0, 30) : []);
const newCode = () => String(crypto.randomInt(100000, 1000000));

async function isMember(code, pid) {
  if (!code || !pid) return false;
  return (await q('SELECT 1 FROM ideagit_c_members WHERE team_code=$1 AND participant_id=$2', [code, pid])).rowCount > 0;
}

function csvCell(v) {
  if (v == null) return '';
  if (v instanceof Date) v = v.toISOString();
  else if (typeof v === 'object') v = JSON.stringify(v);
  v = String(v);
  return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}


// Move the team to the next step of a joint stage (or to the next stage). Used by "Next" on the landing page and by the last "I am done talking".
async function advanceStep(client, code, stage, step, t) {
  const nIdeas = (await client.query('SELECT count(*)::int AS c FROM ideagit_c_nodes WHERE team_code=$1 AND is_finalized AND NOT deleted', [code])).rows[0].c;
  const total = 1 + (stage === 'reflect' ? nIdeas : t.sr_chg_count);   // step 0 is the landing page
  if (step + 1 < total) {
    await client.query('UPDATE ideagit_c_teams SET sr_step=$2, sr_turn=0 WHERE team_code=$1', [code, step + 1]);
    await client.query('INSERT INTO ideagit_c_joint_log (team_code,stage,step) VALUES ($1,$2,$3)', [code, stage, step + 1]);
  } else if (stage === 'reflect') {
    await client.query(`UPDATE ideagit_c_teams SET sr_stage='r2', sr_step=0, sr_turn=0 WHERE team_code=$1`, [code]);
    await client.query(`INSERT INTO ideagit_c_joint_log (team_code,stage,step) VALUES ($1,'r2',0)`, [code]);
  } else await client.query(`UPDATE ideagit_c_teams SET phase='finished', finished_at=now() WHERE team_code=$1`, [code]);
  await client.query(`UPDATE ideagit_c_members SET sr_ack_stage=NULL, sr_ack_step=-1 WHERE team_code=$1`, [code]);
}

// ── routes ────────────────────────────────────────────────────
function register(app, adminAuth) {
  const need = (req, res, next) => (pool ? next() : res.status(503).json({ error: 'Database is not configured.' }));
  const wrap = fn => async (req, res) => {
    try { await fn(req, res); } catch (err) { console.error('Teams error:', err); res.status(500).json({ error: 'Database error' }); }
  };
  const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });

  // Join a team of two by typing its team id. The server hands out the participant id: T<team>.1 for the first member, T<team>.2 for the second.
  // A member who lost the page can come back with the pid they were given (kept in the browser, or picked on the "team is full" screen).
  const teamLabel = id => (/^t\d/i.test(id) ? id.toUpperCase() : 'T' + id);
  app.post('/api/c/team/join', need, wrap(async (req, res) => {
    const b = req.body || {};
    const code = str(b.team_id, 30).trim().toUpperCase().replace(/\s+/g, '');
    const want = cleanPid(b.pid);
    if (!code) return bad(res, 'Please enter your Team ID.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO ideagit_c_teams (team_code, created_by, phase) VALUES ($1,'','instructions') ON CONFLICT DO NOTHING`, [code]);
      await client.query('SELECT 1 FROM ideagit_c_teams WHERE team_code=$1 FOR UPDATE', [code]);   // two people joining at once get different numbers
      const members = (await client.query('SELECT participant_id, member_no FROM ideagit_c_members WHERE team_code=$1 ORDER BY member_no, joined_at', [code])).rows;
      let pid = null, rejoined = false;
      if (want && members.some(m => m.participant_id === want)) { pid = want; rejoined = true; }
      else if (members.length >= 2) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'This team already has two members.', full: true, members: members.map(m => m.participant_id) });
      } else {
        const used = new Set(members.map(m => m.member_no));
        const no = used.has(1) ? 2 : 1;
        pid = teamLabel(code) + '.' + no;
        await client.query('INSERT INTO ideagit_c_members (team_code, participant_id, member_no) VALUES ($1,$2,$3)', [code, pid, no]);
        await client.query(`UPDATE ideagit_c_teams SET created_by=$2 WHERE team_code=$1 AND created_by=''`, [code, pid]);
      }
      await client.query('COMMIT');
      res.json({ ok: true, code, pid, rejoined });
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  }));

  // "Introduce yourself" page: pressed Done. When both members have, the page opens the instructions.
  app.post('/api/c/team/intro-done', need, wrap(async (req, res) => {
    const pid = cleanPid((req.body || {}).pid), code = str((req.body || {}).code, 30);
    if (!(await isMember(code, pid))) return bad(res, 'You are not a member of this team.', 403);
    await q('UPDATE ideagit_c_members SET intro_done=TRUE, intro_done_at=COALESCE(intro_done_at, now()) WHERE team_code=$1 AND participant_id=$2', [code, pid]);
    res.json({ ok: true });
  }));

  // "I finished reading the instructions". The team starts working when both members of the team have.
  app.post('/api/c/team/ready', need, wrap(async (req, res) => {
    const pid = cleanPid((req.body || {}).pid), code = str((req.body || {}).code, 30);
    if (!(await isMember(code, pid))) return bad(res, 'You are not a member of this team.', 403);
    await q('UPDATE ideagit_c_members SET ready=TRUE, ready_at=COALESCE(ready_at, now()) WHERE team_code=$1 AND participant_id=$2', [code, pid]);
    const m = (await q('SELECT count(*)::int AS n, count(*) FILTER (WHERE ready)::int AS r FROM ideagit_c_members WHERE team_code=$1', [code])).rows[0];
    if (m.n >= 2 && m.r === m.n)
      await q(`UPDATE ideagit_c_teams SET phase='working', started_at=now(), instructions_done_at=now() WHERE team_code=$1 AND phase='instructions'`, [code]);
    res.json({ ok: true });
  }));

  // The page asks for everything that changed since last time (also the heartbeat + "which node am I on")
  app.post('/api/c/team/poll', need, wrap(async (req, res) => {
    const b = req.body || {}, pid = cleanPid(b.pid), code = str(b.code, 30);
    const since = Math.max(0, Number(b.since_ms) || 0);
    const cur = typeof b.cur === 'string' && b.cur ? b.cur.slice(0, 80) : null;
    const up = await q('UPDATE ideagit_c_members SET last_seen=now(), current_node_id=$3 WHERE team_code=$1 AND participant_id=$2', [code, pid, cur]);
    if (!up.rowCount) return bad(res, 'You are not a member of this team.', 404);
    const t = (await q(`SELECT *, (extract(epoch from clock_timestamp())*1000)::bigint AS now_ms,
                               (extract(epoch from done_requested_at)*1000)::bigint AS done_requested_ms,
                               (extract(epoch from last_decline_at)*1000)::bigint AS last_decline_ms,
                               (extract(epoch from started_at)*1000)::bigint AS started_ms
                        FROM ideagit_c_teams WHERE team_code=$1`, [code])).rows[0];
    const members = (await q(`SELECT participant_id, member_no, current_node_id, ready, intro_done, done_ok, sr_infl_done, sr_r1_done, sr_r2_done, sr_ack_stage, sr_ack_step,
                                     (last_seen > now() - interval '15 seconds') AS online
                              FROM ideagit_c_members WHERE team_code=$1 ORDER BY member_no, joined_at`, [code])).rows;
    // 5 s look-back: a write that started before the previous poll but committed after it is still picked up
    const nodes = (await q(`SELECT node_id, group_id, parent_id, type, tag, title, body, is_finalized, user_prompt, ai_response, extras,
                                   contributors, created_by, created_at_ms, deleted, deleted_by
                            FROM ideagit_c_nodes
                            WHERE team_code=$1 AND updated_at > to_timestamp(($2::bigint - 5000) / 1000.0)
                            ORDER BY created_at_ms`, [code, since])).rows;
    const out = {
      ok: true, now_ms: Number(t.now_ms), started_ms: Number(t.started_ms) || 0, phase: t.phase, created_by: t.created_by,
      sr: { stage: t.sr_stage, step: t.sr_step, chg_count: t.sr_chg_count, turn: t.sr_turn },
      members: members.map(m => ({ pid: m.participant_id, no: m.member_no, cur: m.current_node_id, online: m.online, ready: m.ready, intro_done: m.intro_done, done_ok: m.done_ok,
                                   infl_done: m.sr_infl_done, r1_done: m.sr_r1_done, r2_done: m.sr_r2_done, ack_stage: m.sr_ack_stage, ack_step: m.sr_ack_step })),
      done: { active: t.done_active, by: t.done_by, round: t.done_round, requested_ms: Number(t.done_requested_ms) || 0,
              decline: t.last_decline_by ? { by: t.last_decline_by, ms: Number(t.last_decline_ms) || 0 } : null },
      nodes: nodes.map(n => ({ ...n, created_at_ms: Number(n.created_at_ms) })),
    };
    if (t.phase === 'self_report' || t.phase === 'finished') {
      out.infl = (await q(`SELECT node_id, from_node_id, participant_id FROM ideagit_c_influence WHERE team_code=$1 AND checked`, [code])).rows;
      out.answers = (await q(`SELECT node_id, participant_id, round, own, own_partner, dep, effort FROM ideagit_c_selfreport WHERE team_code=$1`, [code])).rows;
    }
    res.json(out);
  }));

  // Save / update nodes. Contributors and creator are fixed at creation (edited through /tags).
  app.post('/api/c/nodes/save', need, wrap(async (req, res) => {
    const b = req.body || {}, pid = cleanPid(b.pid), code = str(b.code, 30), nodes = b.nodes;
    if (!(await isMember(code, pid))) return bad(res, 'You are not a member of this team.', 403);
    if (!Array.isArray(nodes) || !nodes.length || nodes.length > 200 || nodes.some(n => !n || typeof n.node_id !== 'string' || !n.node_id))
      return bad(res, 'Invalid nodes.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const n of nodes) {
        const cur = (await client.query('SELECT * FROM ideagit_c_nodes WHERE team_code=$1 AND node_id=$2 FOR UPDATE', [code, n.node_id])).rows[0];
        const extras = Array.isArray(n.extras) ? n.extras : [];
        if (!cur) {
          await client.query(
            `INSERT INTO ideagit_c_nodes (team_code,node_id,group_id,parent_id,type,tag,title,body,is_finalized,user_prompt,ai_response,extras,
                                          created_by,contributors,created_at_ms,created_at,updated_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14::jsonb,$15,to_timestamp($15::bigint/1000.0),$16)`,
            [code, n.node_id, str(n.group_id, 80), n.parent_id ? str(n.parent_id, 80) : null, str(n.type, 40), str(n.tag, 40), str(n.title, 500), str(n.body, 20000),
             !!n.is_finalized, str(n.user_prompt, 20000), str(n.ai_response, 60000), JSON.stringify(extras),
             cleanPid(n.created_by) || pid, JSON.stringify(cleanList(n.contributors)), Number(n.created_at_ms) || Date.now(), pid]);
        } else if (!cur.deleted) {
          const merged = mergeExtras(cur.extras, extras);
          const same = cur.is_finalized === !!n.is_finalized && cur.title === str(n.title, 500) && cur.ai_response === str(n.ai_response, 60000) && canon(cur.extras) === canon(merged);
          if (!same) await client.query(
            `UPDATE ideagit_c_nodes SET title=$3, is_finalized=$4, ai_response=$5, extras=$6::jsonb, updated_by=$7, updated_at=clock_timestamp()
             WHERE team_code=$1 AND node_id=$2`,
            [code, n.node_id, str(n.title, 500), !!n.is_finalized, str(n.ai_response, 60000), JSON.stringify(merged), pid]);
        }
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    res.json({ ok: true, saved: nodes.length });
  }));

  // Edit the contributor tag of a node
  app.post('/api/c/nodes/tags', need, wrap(async (req, res) => {
    const b = req.body || {}, pid = cleanPid(b.pid), code = str(b.code, 30), nodeId = str(b.node_id, 80), list = cleanList(b.contributors), details = str(b.details, 2000).trim();
    if (!(await isMember(code, pid))) return bad(res, 'You are not a member of this team.', 403);
    if (!list.length) return bad(res, 'Choose at least one contributor.');
    const cur = (await q('SELECT contributors FROM ideagit_c_nodes WHERE team_code=$1 AND node_id=$2 AND NOT deleted', [code, nodeId])).rows[0];
    if (!cur) return bad(res, 'Unknown node.', 404);
    if (canon(cur.contributors) !== canon(list) || details) {
      await q('UPDATE ideagit_c_nodes SET contributors=$3::jsonb, updated_by=$4, updated_at=clock_timestamp() WHERE team_code=$1 AND node_id=$2', [code, nodeId, JSON.stringify(list), pid]);
      await q('INSERT INTO ideagit_c_tag_log (team_code,node_id,edited_by,old_contributors,new_contributors,details) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6)',
        [code, nodeId, pid, JSON.stringify(cur.contributors), JSON.stringify(list), details || null]);
    }
    res.json({ ok: true, contributors: list });
  }));

  // Discard: the rows are kept (hidden from everyone) so the research data stays complete
  app.post('/api/c/nodes/discard', need, wrap(async (req, res) => {
    const b = req.body || {}, pid = cleanPid(b.pid), code = str(b.code, 30), ids = Array.isArray(b.node_ids) ? b.node_ids.filter(x => typeof x === 'string').slice(0, 200) : [];
    if (!(await isMember(code, pid))) return bad(res, 'You are not a member of this team.', 403);
    if (!ids.length) return bad(res, 'node_ids is required.');
    await q(`UPDATE ideagit_c_nodes SET deleted=TRUE, deleted_by=$3, deleted_at=now(), updated_by=$3, updated_at=clock_timestamp()
             WHERE team_code=$1 AND node_id = ANY($2::text[]) AND NOT deleted`, [code, ids, pid]);
    res.json({ ok: true });
  }));

  // "Done with task": one member asks, everybody must approve
  app.post('/api/c/done/request', need, wrap(async (req, res) => {
    const pid = cleanPid((req.body || {}).pid), code = str((req.body || {}).code, 30);
    if (!(await isMember(code, pid))) return bad(res, 'You are not a member of this team.', 403);
    const t = (await q('SELECT phase FROM ideagit_c_teams WHERE team_code=$1', [code])).rows[0];
    if (!t || t.phase !== 'working') return bad(res, 'The team is not working right now.');
    const fin = (await q('SELECT count(*)::int AS c FROM ideagit_c_nodes WHERE team_code=$1 AND is_finalized AND NOT deleted', [code])).rows[0].c;
    if (!fin) return bad(res, 'Please finalize at least one idea first.');
    await q(`UPDATE ideagit_c_members SET done_ok = (participant_id=$2) WHERE team_code=$1`, [code, pid]);
    await q(`UPDATE ideagit_c_teams SET done_active=TRUE, done_by=$2, done_round=done_round+1, done_requested_at=now() WHERE team_code=$1`, [code, pid]);
    await settleDone(code);
    res.json({ ok: true });
  }));
  app.post('/api/c/done/respond', need, wrap(async (req, res) => {
    const b = req.body || {}, pid = cleanPid(b.pid), code = str(b.code, 30);
    if (!(await isMember(code, pid))) return bad(res, 'You are not a member of this team.', 403);
    const t = (await q('SELECT done_active FROM ideagit_c_teams WHERE team_code=$1', [code])).rows[0];
    if (!t || !t.done_active) return res.json({ ok: true, inactive: true });
    if (b.approve === true) {
      await q('UPDATE ideagit_c_members SET done_ok=TRUE WHERE team_code=$1 AND participant_id=$2', [code, pid]);
      await settleDone(code);
    } else {   // somebody wants to keep working: back to work for everyone
      await q(`UPDATE ideagit_c_teams SET done_active=FALSE, last_decline_by=$2, last_decline_at=now() WHERE team_code=$1`, [code, pid]);
    }
    res.json({ ok: true });
  }));
  app.post('/api/c/done/cancel', need, wrap(async (req, res) => {
    const pid = cleanPid((req.body || {}).pid), code = str((req.body || {}).code, 30);
    await q('UPDATE ideagit_c_teams SET done_active=FALSE WHERE team_code=$1 AND done_by=$2', [code, pid]);
    res.json({ ok: true });
  }));
  async function settleDone(code) {
    const left = (await q('SELECT count(*)::int AS c FROM ideagit_c_members WHERE team_code=$1 AND NOT done_ok', [code])).rows[0].c;
    if (!left) await q(`UPDATE ideagit_c_teams SET done_active=FALSE, phase='self_report', sr_stage='r1', sr_step=0, done_confirmed_at=now() WHERE team_code=$1 AND phase='working'`, [code]);
  }

  // Questions after the task: influence (per member), then ownership + explanation (per member)
  app.post('/api/c/sr/influence', need, wrap(async (req, res) => {
    const b = req.body || {}, pid = cleanPid(b.pid), code = str(b.code, 30), picks = Array.isArray(b.picks) ? b.picks : [];
    if (!(await isMember(code, pid))) return bad(res, 'You are not a member of this team.', 403);
    if (picks.length > 400 || picks.some(p => !p || typeof p.node_id !== 'string' || typeof p.from_node_id !== 'string')) return bad(res, 'Invalid picks.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM ideagit_c_influence WHERE team_code=$1 AND participant_id=$2', [code, pid]);
      for (const p of picks) await client.query(
        `INSERT INTO ideagit_c_influence (team_code,node_id,from_node_id,participant_id,checked) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT DO NOTHING`, [code, str(p.node_id, 80), str(p.from_node_id, 80), pid, p.checked === true]);
      await client.query('UPDATE ideagit_c_members SET sr_infl_done=TRUE WHERE team_code=$1 AND participant_id=$2', [code, pid]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    res.json({ ok: true });
  }));
  // Ratings, round 1 (before the joint reflection) and round 2 (after it). Each member answers for themselves.
  const QKEYS = ['own', 'own_partner', 'dep', 'effort'];
  app.post('/api/c/sr/round', need, wrap(async (req, res) => {
    const b = req.body || {}, pid = cleanPid(b.pid), code = str(b.code, 30), round = Number(b.round), answers = Array.isArray(b.answers) ? b.answers : [];
    if (!(await isMember(code, pid))) return bad(res, 'You are not a member of this team.', 403);
    if (round !== 1 && round !== 2) return bad(res, 'Invalid round.');
    if (!answers.length || answers.length > 200 || answers.some(a => !a || typeof a.node_id !== 'string' || QKEYS.some(k => !(a[k] >= 1 && a[k] <= 5))))
      return bad(res, 'Please answer every question.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const t = (await client.query('SELECT phase, sr_stage FROM ideagit_c_teams WHERE team_code=$1 FOR UPDATE', [code])).rows[0];
      if (!t || t.phase !== 'self_report' || t.sr_stage !== (round === 1 ? 'r1' : 'r2')) { await client.query('ROLLBACK'); return res.json({ ok: true, stale: true }); }
      for (const a of answers) {
        const v = QKEYS.map(k => Math.round(Number(a[k])));
        let changed = null;
        if (round === 2) {
          const r1 = (await client.query('SELECT own, own_partner, dep, effort FROM ideagit_c_selfreport WHERE team_code=$1 AND node_id=$2 AND participant_id=$3 AND round=1', [code, a.node_id, pid])).rows[0];
          changed = r1 ? QKEYS.filter((k, i) => r1[k] != null && r1[k] !== v[i]) : [];
        }
        await client.query(
          `INSERT INTO ideagit_c_selfreport (team_code,node_id,participant_id,round,own,own_partner,dep,effort,changed_questions) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
           ON CONFLICT (team_code,node_id,participant_id,round) DO UPDATE SET own=EXCLUDED.own, own_partner=EXCLUDED.own_partner, dep=EXCLUDED.dep,
             effort=EXCLUDED.effort, changed_questions=EXCLUDED.changed_questions, created_at=now()`,
          [code, str(a.node_id, 80), pid, round, v[0], v[1], v[2], v[3], changed ? JSON.stringify(changed) : null]);
      }
      await client.query(`UPDATE ideagit_c_members SET ${round === 1 ? 'sr_r1_done' : 'sr_r2_done'}=TRUE WHERE team_code=$1 AND participant_id=$2`, [code, pid]);
      const left = (await client.query(`SELECT count(*)::int AS c FROM ideagit_c_members WHERE team_code=$1 AND NOT ${round === 1 ? 'sr_r1_done' : 'sr_r2_done'}`, [code])).rows[0].c;
      if (!left) {   // both members have answered: on to the joint step
        if (round === 1) {
          await client.query(`UPDATE ideagit_c_teams SET sr_stage='reflect', sr_step=0 WHERE team_code=$1`, [code]);
          await client.query(`INSERT INTO ideagit_c_joint_log (team_code,stage,step) VALUES ($1,'reflect',0)`, [code]);
        } else {
          const n = (await client.query(`SELECT COALESCE(sum(jsonb_array_length(changed_questions)),0)::int AS n FROM ideagit_c_selfreport WHERE team_code=$1 AND round=2`, [code])).rows[0].n;
          if (n > 0) {
            await client.query(`UPDATE ideagit_c_teams SET sr_stage='chg', sr_step=0, sr_chg_count=$2 WHERE team_code=$1`, [code, n]);
            await client.query(`INSERT INTO ideagit_c_joint_log (team_code,stage,step) VALUES ($1,'chg',0)`, [code]);
          } else await client.query(`UPDATE ideagit_c_teams SET phase='finished', finished_at=now(), sr_chg_count=0 WHERE team_code=$1`, [code]);
        }
        await client.query(`UPDATE ideagit_c_members SET sr_ack_stage=NULL, sr_ack_step=-1 WHERE team_code=$1`, [code]);
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    res.json({ ok: true });
  }));

  // A joint step (reflection per idea, reflection per changed answer): it moves on when BOTH members have pressed Next.
  app.post('/api/c/sr/joint-next', need, wrap(async (req, res) => {
    const b = req.body || {}, pid = cleanPid(b.pid), code = str(b.code, 30), stage = str(b.stage, 10), step = Number(b.step);
    if (!(await isMember(code, pid))) return bad(res, 'You are not a member of this team.', 403);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const t = (await client.query('SELECT phase, sr_stage, sr_step, sr_chg_count FROM ideagit_c_teams WHERE team_code=$1 FOR UPDATE', [code])).rows[0];
      if (!t || t.phase !== 'self_report' || t.sr_stage !== stage || t.sr_step !== step || !['reflect', 'chg'].includes(stage)) { await client.query('ROLLBACK'); return res.json({ ok: true, stale: true }); }
      await client.query('UPDATE ideagit_c_members SET sr_ack_stage=$3, sr_ack_step=$4 WHERE team_code=$1 AND participant_id=$2', [code, pid, stage, step]);
      const left = (await client.query('SELECT count(*)::int AS c FROM ideagit_c_members WHERE team_code=$1 AND NOT (sr_ack_stage=$2 AND sr_ack_step=$3)', [code, stage, step])).rows[0].c;
      if (!left) await advanceStep(client, code, stage, step, t);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    res.json({ ok: true });
  }));


  // Reflection steps: the two members talk one after the other. "I am done talking" hands over to the second speaker; the second one's press moves the team on.
  // The page decides who speaks first (it alternates per idea; for a changed answer the owner of the answer starts) and sends the turn it is leaving.
  app.post('/api/c/sr/talk-done', need, wrap(async (req, res) => {
    const b = req.body || {}, pid = cleanPid(b.pid), code = str(b.code, 30), stage = str(b.stage, 10), step = Number(b.step), turn = Number(b.turn);
    if (!(await isMember(code, pid))) return bad(res, 'You are not a member of this team.', 403);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const t = (await client.query('SELECT phase, sr_stage, sr_step, sr_turn, sr_chg_count FROM ideagit_c_teams WHERE team_code=$1 FOR UPDATE', [code])).rows[0];
      if (!t || t.phase !== 'self_report' || t.sr_stage !== stage || t.sr_step !== step || t.sr_turn !== turn || step < 1 || !['reflect', 'chg'].includes(stage) || (turn !== 0 && turn !== 1)) {
        await client.query('ROLLBACK'); return res.json({ ok: true, stale: true });
      }
      await client.query('INSERT INTO ideagit_c_joint_log (team_code,stage,step,turn,by_pid) VALUES ($1,$2,$3,$4,$5)', [code, stage, step, turn, pid]);
      if (turn === 0 && stage === 'reflect') await client.query('UPDATE ideagit_c_teams SET sr_turn=1 WHERE team_code=$1', [code]);   // reflection: the second person talks next; changed answer: only the owner talks, so the step ends here
      else await advanceStep(client, code, stage, step, t);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    res.json({ ok: true });
  }));

  // Admin page for Condition C teams: list them and delete one (same password as /admin):  /admin/c/teams
  app.get('/admin/c/teams', adminAuth, need, wrap(async (req, res) => {
    const rows = (await q(`SELECT t.team_code, t.phase, t.created_at,
        (SELECT count(*)::int FROM ideagit_c_members m WHERE m.team_code=t.team_code) AS members,
        (SELECT count(*)::int FROM ideagit_c_nodes n WHERE n.team_code=t.team_code AND NOT n.deleted) AS ideas
      FROM ideagit_c_teams t ORDER BY t.created_at DESC`)).rows;
    const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    res.type('html').send(`<!DOCTYPE html><meta charset="utf-8"><title>Condition C teams</title>
<style>body{font:15px system-ui;margin:30px;max-width:820px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:8px;text-align:left}button{background:#c0392b;color:#fff;border:0;border-radius:6px;padding:6px 12px;cursor:pointer}</style>
<h2>Condition C teams</h2>
<table><tr><th>Team ID</th><th>Stage</th><th>Members</th><th>Ideas</th><th>Created</th><th></th></tr>
${rows.map(r => `<tr><td>${esc(r.team_code)}</td><td>${esc(r.phase)}</td><td>${r.members}</td><td>${r.ideas}</td><td>${esc(new Date(r.created_at).toISOString().slice(0, 16).replace('T', ' '))}</td><td><button data-c="${esc(r.team_code)}">Delete</button></td></tr>`).join('') || '<tr><td colspan="6">No teams.</td></tr>'}
</table>
<p>Deleting a team removes its members, ideas, influence picks, ratings and logs permanently. Download the CSVs first if you need them.</p>
<script>document.querySelectorAll('button[data-c]').forEach(b=>b.onclick=async()=>{const c=b.dataset.c;if(!confirm('Permanently delete team '+c+' and all its data?'))return;
const r=await fetch('/admin/c/teams/delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:c})});
if(r.ok)location.reload();else alert('Could not delete the team.');});</script>`);
  }));
  app.post('/admin/c/teams/delete', adminAuth, need, wrap(async (req, res) => {
    const code = str((req.body || {}).code, 30);
    if (!code) return bad(res, 'Missing team ID.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const t of ['joint_log', 'selfreport', 'ownership', 'influence', 'tag_log', 'nodes', 'members'])
        await client.query(`DELETE FROM ideagit_c_${t} WHERE team_code=$1`, [code]);
      await client.query('DELETE FROM ideagit_c_teams WHERE team_code=$1', [code]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    res.json({ ok: true });
  }));

  // ── Data download for the researchers (same password as /admin): /admin/c ──
  // ONE csv: one row per idea version (node), for every ticked team, with both members' contributions, influence picks, ownership answers and self-reports in columns.
  const TABLES = ['teams', 'members', 'nodes', 'tag_log', 'influence', 'ownership', 'selfreport', 'joint_log'];
  const ORDER = { nodes: 'team_code, created_at_ms', tag_log: 'id', joint_log: 'id', teams: 'created_at' };
  const pickTeams = req => String(req.query.teams || '').split(',').map(x => x.trim()).filter(Boolean);   // none given = all teams
  async function tableCsv(name, teams) {
    const where = teams.length ? 'WHERE team_code = ANY($1)' : '';
    const r = await q(`SELECT * FROM ideagit_c_${name} ${where} ORDER BY ${ORDER[name] || 'team_code'}`, teams.length ? [teams] : []);
    const cols = r.fields.map(f => f.name);
    return '﻿' + [cols.join(',')].concat(r.rows.map(row => cols.map(c => csvCell(row[c])).join(','))).join('\n');
  }
  async function combinedCsv(teams) {
    const where = teams.length ? 'WHERE team_code = ANY($1)' : '', prm = teams.length ? [teams] : [];
    const get = async (t, order) => (await q(`SELECT * FROM ideagit_c_${t} ${where} ORDER BY ${order}`, prm)).rows;
    const [T, M, N, TL, INF, OWN, SR] = await Promise.all([get('teams', 'created_at'), get('members', 'team_code, member_no'), get('nodes', 'team_code, created_at_ms'),
      get('tag_log', 'id'), get('influence', 'team_code'), get('ownership', 'team_code'), get('selfreport', 'team_code, round')]);
    const by = (rows, f) => rows.reduce((o, r) => ((o[f(r)] = o[f(r)] || []).push(r), o), {});
    const teamOf = Object.fromEntries(T.map(t => [t.team_code, t])), mem = by(M, r => r.team_code), nodesBy = by(N, r => r.team_code);
    const tlBy = by(TL, r => r.team_code + '|' + r.node_id);
    const inflBy = by(INF.filter(r => r.checked), r => r.team_code + '|' + r.node_id + '|' + r.participant_id);
    const ownBy = Object.fromEntries(OWN.map(r => [r.team_code + '|' + r.node_id + '|' + r.participant_id, r]));
    const srBy = Object.fromEntries(SR.map(r => [r.team_code + '|' + r.node_id + '|' + r.participant_id + '|' + r.round, r]));
    const iso = v => v ? new Date(v).toISOString() : '';
    // calculated semantic distances (admin page → "Compute semantic distances"): key "C:<team>|<node>" (final) or "C:<team>|<a>|<b>" (branch pair)
    const DIST = {}; try { (await q(`SELECT kind, item_key, distance FROM ideagit_distances WHERE item_key LIKE 'C:%'`)).rows.forEach(x => { DIST[x.kind + '|' + x.item_key] = x.distance; }); } catch (e) {}
    const head = ['team_code', 'team_stage', 'ideating_started_at', 'team_finished_at', 'm1_participant_id', 'm2_participant_id',
      'tree_number', 'node_id', 'group_id', 'parent_id', 'depth', 'n_children', 'type', 'tag', 'is_ai_node', 'is_finalized', 'is_discarded', 'discarded_by', 'on_finalized_path',
      'created_at', 'created_ms', 'created_by', 'created_by_member', 'custom_prompt', 'title', 'body', 'user_prompt', 'ai_response',
      'contributors', 'contributed_by_m1', 'contributed_by_m2', 'contributor_details', 'contributor_edits', 'contributor_log', 'extras'];
    ['m1', 'm2'].forEach(m => head.push(`${m}_influenced_by`, `${m}_ownership`, `${m}_ownership_label`, `${m}_ownership_explanation`,
      `${m}_own_r1`, `${m}_own_partner_r1`, `${m}_dep_r1`, `${m}_effort_r1`, `${m}_own_r2`, `${m}_own_partner_r2`, `${m}_dep_r2`, `${m}_effort_r2`, `${m}_changed_questions`));
    head.push('final_sig_calculated', 'branch_div_calculated');   // cosine distance root → finalized idea (finalized rows) / mean cosine distance between the children of a branching node (parent rows)
    const out = [head.join(',')];
    for (const code of Object.keys(nodesBy).sort()) {
      const t = teamOf[code] || {}, ms = (mem[code] || []).slice(0, 2), rows = nodesBy[code], byId = Object.fromEntries(rows.map(r => [r.node_id, r]));
      const live = rows.filter(r => !r.deleted), kids = {}, kidIds = {}; live.forEach(r => { if (r.parent_id && byId[r.parent_id]) { kids[r.parent_id] = (kids[r.parent_id] || 0) + 1; (kidIds[r.parent_id] = kidIds[r.parent_id] || []).push(r.node_id); } });
      const branchDist = id => { const c = kidIds[id] || [], d = []; for (let i = 0; i < c.length; i++) for (let j = i + 1; j < c.length; j++) { const v = DIST['branch|C:' + code + '|' + c[i] + '|' + c[j]] ?? DIST['branch|C:' + code + '|' + c[j] + '|' + c[i]]; if (v != null) d.push(v); } return d.length ? d.reduce((a, b) => a + b, 0) / d.length : ''; };
      const depth = r => { let d = 0, c = r; while (c && c.parent_id && byId[c.parent_id] && d < 500) { c = byId[c.parent_id]; d++; } return d; };
      const onFin = new Set(); live.filter(r => r.is_finalized).forEach(r => { let c = r, g = 0; while (c && g++ < 500) { onFin.add(c.node_id); c = c.parent_id ? byId[c.parent_id] : null; } });
      const groups = []; rows.forEach(r => { const g = r.group_id || r.node_id; if (!groups.includes(g)) groups.push(g); });
      const pidNo = Object.fromEntries(ms.map((m, i) => [m.participant_id, i + 1]));
      for (const r of rows) {
        const ex = Array.isArray(r.extras) ? r.extras : [], contrib = Array.isArray(r.contributors) ? r.contributors : [];
        const det = ex.filter(x => x && x.type === 'contributor_details').sort((a, b) => (a.ts || 0) - (b.ts || 0)).pop();
        const log = (tlBy[code + '|' + r.node_id] || []).map(x => ({ by: x.edited_by, old: x.old_contributors, new: x.new_contributors, details: x.details, ts: iso(x.ts) }));
        const line = [code, t.phase, iso(t.instructions_done_at), iso(t.finished_at), (ms[0] || {}).participant_id || '', (ms[1] || {}).participant_id || '',
          groups.indexOf(r.group_id || r.node_id) + 1, r.node_id, r.group_id, r.parent_id, depth(r), kids[r.node_id] || 0, r.type, r.tag,
          r.tag === 'ai-generated' || r.tag === 'ai-modification' ? 1 : 0, r.is_finalized ? 1 : 0, r.deleted ? 1 : 0, r.deleted_by, onFin.has(r.node_id) && !r.deleted ? 1 : 0,
          iso(r.created_at), r.created_at_ms, r.created_by, pidNo[r.created_by] || '', ex.some(x => x && x.type === 'custom_prompt') ? 1 : 0, r.title, r.body, r.user_prompt, r.ai_response,
          JSON.stringify(contrib), ms[0] && contrib.includes(ms[0].participant_id) ? 1 : 0, ms[1] && contrib.includes(ms[1].participant_id) ? 1 : 0,
          det ? det.text : '', log.length, log.length ? JSON.stringify(log) : '', JSON.stringify(ex)];
        for (const m of [ms[0], ms[1]]) {
          const pid = m && m.participant_id, k = code + '|' + r.node_id + '|' + pid;
          if (!pid) { line.push(...Array(13).fill('')); continue; }
          const o = ownBy[k], a = srBy[k + '|1'], b = srBy[k + '|2'], fin = r.is_finalized && !r.deleted;
          line.push(fin ? JSON.stringify((inflBy[k] || []).map(x => x.from_node_id)) : '', o ? o.ownership : '', o ? o.ownership_label : '', o ? o.explanation : '',
            a ? a.own : '', a ? a.own_partner : '', a ? a.dep : '', a ? a.effort : '', b ? b.own : '', b ? b.own_partner : '', b ? b.dep : '', b ? b.effort : '',
            b && b.changed_questions ? JSON.stringify(b.changed_questions) : '');
        }
        const fin = r.is_finalized && !r.deleted && depth(r) > 0 ? DIST['final|C:' + code + '|' + r.node_id] : null;
        line.push(fin == null ? '' : fin, !r.deleted && (kids[r.node_id] || 0) >= 2 ? branchDist(r.node_id) : '');
        out.push(line.map(csvCell).join(','));
      }
    }
    return '﻿' + out.join('\n');
  }

  app.get('/admin/c', adminAuth, need, wrap(async (req, res) => {
    const rows = (await q(`SELECT t.team_code, t.phase, t.created_at,
        (SELECT string_agg(m.participant_id, ', ' ORDER BY m.member_no) FROM ideagit_c_members m WHERE m.team_code=t.team_code) AS pids,
        (SELECT count(*)::int FROM ideagit_c_nodes n WHERE n.team_code=t.team_code AND NOT n.deleted) AS ideas,
        (SELECT count(*)::int FROM ideagit_c_nodes n WHERE n.team_code=t.team_code AND NOT n.deleted AND n.is_finalized) AS finalized
      FROM ideagit_c_teams t ORDER BY t.created_at DESC`)).rows;
    const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const STAGE = { lobby: 'Waiting', working: 'Ideating', self_report: 'Questions', finished: 'Finished' };
    res.type('html').send(`<!DOCTYPE html><meta charset="utf-8"><title>Condition C · data</title>
<style>body{font:15px system-ui;margin:30px;max-width:980px;color:#222}h2{margin-top:0}table{border-collapse:collapse;width:100%;margin:14px 0}td,th{border-bottom:1px solid #ddd;padding:8px;text-align:left}
button{background:#2563eb;color:#fff;border:0;border-radius:6px;padding:8px 14px;cursor:pointer;font:inherit}button:disabled{background:#9ca3af;cursor:not-allowed}.muted{color:#666}</style>
<h2>Condition C · download data</h2>
<p class="muted">All teams are ticked. Untick the teams you do not want. One CSV is downloaded, with one row per idea version and the answers of <b>both</b> members of every ticked team.</p>
<table><tr><th><input type="checkbox" id="all" checked title="Select all"></th><th>Team ID</th><th>Participants</th><th>Stage</th><th>Ideas</th><th>Finalized</th><th>Created (UTC)</th></tr>
${rows.map(r => `<tr><td><input type="checkbox" class="t" checked value="${esc(r.team_code)}"></td><td>${esc(r.team_code)}</td><td>${esc(r.pids || '')}</td><td>${esc(STAGE[r.phase] || r.phase)}</td><td>${r.ideas}</td><td>${r.finalized}</td><td>${esc(new Date(r.created_at).toISOString().slice(0, 16).replace('T', ' '))}</td></tr>`).join('') || '<tr><td colspan="7">No teams yet.</td></tr>'}
</table>
<p><button id="dl">Download data (CSV)</button> <span id="n" class="muted"></span></p>
<p class="muted"><a href="/admin/c/teams">Delete teams</a></p>
<script>
const $=s=>[...document.querySelectorAll(s)], sel=()=>$('.t:checked').map(x=>x.value);
function upd(){const n=sel().length;document.getElementById('dl').disabled=!n;document.getElementById('n').textContent=n+' of '+$('.t').length+' teams selected';}
document.getElementById('all').onchange=e=>{$('.t').forEach(x=>x.checked=e.target.checked);upd();};
$('.t').forEach(x=>x.onchange=upd); upd();
document.getElementById('dl').onclick=()=>{location.href='/admin/c/data.csv?teams='+encodeURIComponent(sel().join(','));};
</script>`);
  }));
  app.get('/admin/c/data.csv', adminAuth, need, wrap(async (req, res) => {
    const teams = pickTeams(req);   // none given = every team
    res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', 'attachment; filename="conditionC_data.csv"').send(await combinedCsv(teams));
  }));
  // single CSV; ?teams=A,B limits it to those teams (no ?teams = every team)
  app.get('/admin/c/:name.csv', adminAuth, need, wrap(async (req, res) => {
    const name = req.params.name;
    if (!TABLES.includes(name)) return bad(res, 'Unknown table.', 404);
    res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="conditionC_${name}.csv"`).send(await tableCsv(name, pickTeams(req)));
  }));
}

// ── used by the rating pages ──────────────────────────────────
// Teams that can be rated (admin ticks them on the admin page)
async function listTeamsForRating() {
  if (!pool) return [];
  return (await q(`SELECT t.team_code, t.phase, t.created_at,
      (SELECT string_agg(m.participant_id, ', ' ORDER BY m.member_no) FROM ideagit_c_members m WHERE m.team_code=t.team_code) AS pids,
      (SELECT count(*)::int FROM ideagit_c_nodes n WHERE n.team_code=t.team_code AND NOT n.deleted AND n.is_finalized) AS finalized
    FROM ideagit_c_teams t ORDER BY t.created_at DESC`)).rows;
}
// Non-discarded nodes of the given teams, in the shape Measures.prep() expects (participant_id = "C:<team>")
async function getTeamNodes(teamCodes) {
  if (!pool || !teamCodes.length) return [];
  return (await q(`SELECT team_code, 'C:' || team_code AS participant_id, node_id, group_id, parent_id, type, tag, title, body, is_finalized, '[]'::jsonb AS extras,
      COALESCE(created_at_ms, (EXTRACT(EPOCH FROM created_at) * 1000)::bigint) AS created_ms
    FROM ideagit_c_nodes WHERE team_code = ANY($1::text[]) AND NOT deleted ORDER BY team_code, created_at_ms NULLS LAST, node_id`, [teamCodes])).rows;
}

module.exports = { register, initTeamsDb, listTeamsForRating, getTeamNodes };
