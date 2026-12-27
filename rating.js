// ============================================================
//  IdeaForest — rating process
//  - rater accounts (username + password created by the admin)
//  - the item pool: finalized ideas of the ticked participants (Conditions A and B) and of the ticked Condition C teams
//  - round 1 = a random 20% of the finalized ideas of EACH condition (same set for every rater), rated before the raters meet
//  - round 2 = every idea, opened by the admin after the discussion
//  Raters only ever get the idea content: no participant, team or condition.
// ============================================================

const crypto = require('crypto');
const Measures = require('./public/measures.js');
const DB = require('./db');
const Teams = require('./teams');

const OK = { originality: ['1', '2', '3', '4'], effectiveness: ['1', '2', '3', '4'], branch_div: ['yes', 'maybe', 'no'], final_sig: ['yes', 'maybe', 'no'] };
const STAGE = ['quality', 'branch_div', 'final_sig'];
const SAMPLE_SHARE = 0.2;
const COND_NAME = { 'ai-only': 'AI only', 'idea-tree': 'Idea Tree', C: 'Condition C (pairs)', other: 'Other / not recorded' };

const groupBy = (rows, key) => rows.reduce((o, r) => ((o[r[key]] = o[r[key]] || []).push(r), o), {});
const hash = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
const secret = () => process.env.RATER_SECRET || process.env.ADMIN_PASSWORD || process.env.VIEW_PASSWORD || 'ideaforest';
const opaque = k => crypto.createHash('sha256').update((process.env.ADMIN_PASSWORD || 'ideaforest') + k).digest('hex').slice(0, 16);
const questionsOf = it => (it.measure === 'quality' ? ['originality', 'effectiveness'] : [it.measure]);

// ── accounts ──────────────────────────────────────────────────
const hashPw = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');
async function setUser(username, password) {
  const salt = crypto.randomBytes(16).toString('hex');
  await DB.query(`INSERT INTO ideagit_rater_users (username, salt, hash) VALUES ($1,$2,$3)
    ON CONFLICT (username) DO UPDATE SET salt = EXCLUDED.salt, hash = EXCLUDED.hash`, [username, salt, hashPw(password, salt)]);
}
async function checkUser(username, password) {
  const r = (await DB.query('SELECT salt, hash FROM ideagit_rater_users WHERE username = $1', [username])).rows[0];
  if (!r) { hashPw(password, 'x'.repeat(32)); return false; }          // same work whether or not the user exists
  const a = Buffer.from(hashPw(password, r.salt), 'hex'), b = Buffer.from(r.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const accounts = async () => (await DB.query('SELECT username FROM ideagit_rater_users ORDER BY username')).rows.map(r => r.username);
function makeToken(username) {
  const body = Buffer.from(username).toString('base64url') + '.' + (Date.now() + 24 * 3600 * 1000);
  return body + '.' + crypto.createHmac('sha256', secret()).update(body).digest('hex');
}
async function readToken(tok) {
  const p = String(tok || '').split('.'); if (p.length !== 3) return null;
  const body = p[0] + '.' + p[1], good = crypto.createHmac('sha256', secret()).update(body).digest('hex');
  if (p[2].length !== good.length || !crypto.timingSafeEqual(Buffer.from(p[2]), Buffer.from(good))) return null;
  if (Number(p[1]) < Date.now()) return null;
  const name = Buffer.from(p[0], 'base64url').toString();
  return (await accounts()).includes(name) ? name : null;               // deleting an account ends its session
}

// ── which raters count ────────────────────────────────────────
// Raters chosen on the admin page (none chosen yet = every account and every name that has ratings).
async function activeRaters() {
  const c = await DB.getCfg('activeRaters', null); if (Array.isArray(c)) return c;
  const names = (await DB.query('SELECT DISTINCT rater FROM ideagit_ratings')).rows.map(r => r.rater);
  return [...new Set([...(await accounts()), ...names])].sort();
}
async function gatingRaters() { const acc = new Set(await accounts()); return (await activeRaters()).filter(n => acc.has(n)); }   // only accounts can actually rate
const round2Open = async () => (await DB.getCfg('round2Open', false)) === true;

// ── the item pool ─────────────────────────────────────────────
let _cache = null;
const invalidate = () => { _cache = null; };
async function buildPool() {
  if (_cache && Date.now() - _cache.t < 4000) return _cache.pool;
  const out = [], add = (pid, cond, rows) => {
    const it = Measures.items(pid, Measures.prep(rows));
    it.quality.forEach(i => out.push({ measure: 'quality', cond, ...i })); it.branch.forEach(i => out.push({ measure: 'branch_div', cond, ...i }));
    it.final.forEach(i => out.push({ measure: 'final_sig', cond, ...i }));
  };
  const by = groupBy(await DB.getNodesFor(await DB.getSelection()), 'participant_id');
  Object.keys(by).forEach(pid => add(pid, Measures.condCat(by[pid][0].study_condition), by[pid]));
  const byT = groupBy(await Teams.getTeamNodes(await DB.getCfg('ratingTeams', [])), 'participant_id');
  Object.keys(byT).forEach(pid => add(pid, 'C', byT[pid]));
  _cache = { t: Date.now(), pool: out }; return out;
}

// ── the random 20% sample (finalized ideas, 20% of each condition; stays fixed once drawn) ──
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
async function drawSample(pool) {
  const strata = {}; pool.filter(i => i.measure === 'quality').forEach(i => (strata[i.cond] = strata[i.cond] || []).push(i.key));
  const picks = []; Object.keys(strata).forEach(c => shuffle(strata[c]).slice(0, Math.max(1, Math.round(strata[c].length * SAMPLE_SHARE))).forEach(k => picks.push([k, c])));
  await DB.query('DELETE FROM ideagit_rating_sample');
  for (const [k, c] of picks) await DB.query('INSERT INTO ideagit_rating_sample (idea_key, cond) VALUES ($1,$2)', [k, c]);
  return picks.length;
}
const sampleLocked = async () => Number((await DB.query(`SELECT count(*)::int AS n FROM ideagit_ratings WHERE phase = 'calibration'`)).rows[0].n) > 0;
// Until a rater has rated something in round 1, the sample follows the current selection: 20% of the finalized ideas of EACH condition in the pool
// (ideas that are already sampled stay; ideas are only added or removed when the selection or the number of ideas changed).
// Once rating has started the sample is frozen.
async function balanceSample(pool, rows) {
  const strata = {}; pool.filter(i => i.measure === 'quality').forEach(i => (strata[i.cond] = strata[i.cond] || []).push(i.key));
  const sets = {}; Object.keys(strata).forEach(c => { sets[c] = new Set(strata[c]); }); const keepBy = {}, drop = [], add = [];
  rows.forEach(r => { if (sets[r.cond] && sets[r.cond].has(r.idea_key)) (keepBy[r.cond] = keepBy[r.cond] || []).push(r.idea_key); else drop.push(r.idea_key); });
  Object.keys(strata).forEach(c => {
    const target = Math.max(1, Math.round(strata[c].length * SAMPLE_SHARE)), cur = shuffle((keepBy[c] || []).slice());
    cur.slice(target).forEach(k => drop.push(k));
    const have = new Set(cur.slice(0, target)); shuffle(strata[c].filter(k => !have.has(k))).slice(0, target - have.size).forEach(k => add.push([k, c]));
  });
  for (const k of drop) await DB.query('DELETE FROM ideagit_rating_sample WHERE idea_key = $1', [k]);
  for (const [k, c] of add) await DB.query('INSERT INTO ideagit_rating_sample (idea_key, cond) VALUES ($1,$2) ON CONFLICT (idea_key) DO NOTHING', [k, c]);
}
async function getSample(pool) {
  const read = async () => (await DB.query('SELECT idea_key, cond FROM ideagit_rating_sample')).rows;
  let rows = await read();
  if (pool.length && !(await sampleLocked())) { await balanceSample(pool, rows); rows = await read(); }
  return new Set(rows.map(r => r.idea_key));
}
// the questions of the sampled ideas, plus the branch-divergence pairs found in the trees of those ideas
function calibrationItems(pool, sample) {
  const trees = new Set(pool.filter(i => i.measure === 'quality' && sample.has(i.key)).map(i => i.tree));
  return pool.filter(i => (i.measure === 'branch_div' ? trees.has(i.tree) : sample.has(i.key)));
}

// ── progress ──────────────────────────────────────────────────
// ratings: rows of ONE rater and ONE phase. Idea = finalized idea (its originality, effectiveness and, when edited, final-significance questions).
function progressOf(items, ratings) {
  const have = new Set(ratings.map(r => r.measure + '::' + r.item_key));
  const finalKeys = new Set(items.filter(i => i.measure === 'final_sig').map(i => i.key));
  let qTotal = 0, qLeft = 0, iTotal = 0, iLeft = 0;
  items.forEach(it => {
    const left = questionsOf(it).filter(m => !have.has(m + '::' + it.key)).length;
    qTotal += questionsOf(it).length; qLeft += left;
    if (it.measure === 'quality') { iTotal++; if (left || (finalKeys.has(it.key) && !have.has('final_sig::' + it.key))) iLeft++; }
  });
  return { ideasTotal: iTotal, ideasLeft: iLeft, questionsTotal: qTotal, questionsLeft: qLeft };
}

// ── differences between the raters on the first 20% ───────────
async function differences(isAdmin, me) {
  const raters = await gatingRaters(), pool = await buildPool(), items = calibrationItems(pool, await getSample(pool));
  const rows = (await DB.getRatings(null, 'calibration')).filter(r => raters.includes(r.rater));
  const by = {}; raters.forEach(r => { by[r] = {}; }); rows.forEach(r => { by[r.rater][r.measure + '::' + r.item_key] = r.value; });
  const prog = {}; raters.forEach(r => { prog[r] = progressOf(items, rows.filter(x => x.rater === r)); });
  const finished = raters.filter(r => prog[r].questionsLeft === 0), waiting = raters.filter(r => prog[r].questionsLeft > 0);
  const out = { raters, finished, waiting, complete: raters.length >= 2 && !waiting.length, differing: [], summary: [] };
  if (!isAdmin && !finished.includes(me)) { out.hidden = true; return out; }                    // a rater sees the comparison only after finishing their own 20%
  if (!isAdmin && !out.complete) { out.hidden = true; return out; }
  const stat = {}; const sorted = items.slice().sort((a, b) => STAGE.indexOf(a.measure) - STAGE.indexOf(b.measure) || hash(a.key) - hash(b.key));
  sorted.forEach(it => questionsOf(it).forEach(m => {
    const vals = {}; raters.forEach(r => { vals[r] = by[r][m + '::' + it.key]; });
    if (raters.some(r => vals[r] === undefined)) return;                                       // only questions every rater has answered
    const s = stat[m] = stat[m] || { measure: m, compared: 0, same: 0 }; s.compared++;
    if (new Set(Object.values(vals)).size === 1) s.same++;
    else out.differing.push({ question: m, measure: it.measure, text: it.text, a: it.a, b: it.b, root: it.root, final: it.final, answers: vals });
  }));
  out.summary = ['originality', 'effectiveness', 'branch_div', 'final_sig'].filter(m => stat[m]).map(m => stat[m]);
  return out;
}

// ── routes ────────────────────────────────────────────────────
function register(app, { adminAuth, needDb, wrap }) {
  const auth = (fn) => async (req, res) => {
    try {
      const name = await readToken(req.headers['x-rater-token']);
      if (!name) return res.status(401).json({ error: 'Please sign in again.' });
      await fn(req, res, name);
    } catch (err) { console.error(err); res.status(500).json({ error: 'Database error' }); }
  };

  app.post('/api/rate/login', needDb, wrap(async (req, res) => {
    const username = String((req.body || {}).username || '').trim().slice(0, 60), password = String((req.body || {}).password || '');
    if (!username || !password) return res.status(400).json({ error: 'Enter your username and password.' });
    if (!(await checkUser(username, password))) return res.status(401).json({ error: 'Wrong username or password.' });
    await DB.touchRater(username); res.json({ name: username, token: makeToken(username) });
  }));

  app.get('/api/rate/items', needDb, auth(async (req, res, rater) => {
    const pool = await buildPool(), r2 = await round2Open(), phase = r2 ? 'main' : 'calibration';
    const sample = await getSample(pool), calib = calibrationItems(pool, sample), set = r2 ? pool : calib;
    const sorted = set.slice().sort((a, b) => STAGE.indexOf(a.measure) - STAGE.indexOf(b.measure) || hash(rater + a.key) - hash(rater + b.key));
    const mine = await DB.getRatings(rater, phase), idOf = {}; sorted.forEach(i => { idOf[i.key] = opaque(i.key); });
    const ratings = {}; mine.forEach(r => { if (idOf[r.item_key]) ratings[r.measure + '::' + idOf[r.item_key]] = r.value; });
    const body = { items: sorted.map(i => ({ measure: i.measure, id: idOf[i.key], text: i.text, a: i.a, b: i.b, root: i.root, final: i.final })), ratings, phase, round2Open: r2 };
    if (!r2) { body.calibrationDone = progressOf(calib, mine).questionsLeft === 0 && calib.length > 0; body.bothDone = (await differences(false, rater)).complete; }
    res.json(body);
  }));

  app.post('/api/rate/save', needDb, auth(async (req, res, rater) => {
    const { measure, id, value, phase } = req.body || {};
    if (typeof id !== 'string' || !OK[measure] || !OK[measure].includes(String(value))) return res.status(400).json({ error: 'Invalid rating.' });
    const r2 = await round2Open(), cur = r2 ? 'main' : 'calibration';
    if (phase !== cur) return res.status(409).json({ error: 'The rating round has changed. Please reload the page.' });
    const pool = await buildPool(), allowed = r2 ? pool : calibrationItems(pool, await getSample(pool));
    const item = allowed.find(i => opaque(i.key) === id && questionsOf(i).includes(measure));
    if (!item) return res.status(404).json({ error: 'Unknown item.' });
    await DB.saveRating(rater, measure, item.key, String(value), cur); res.json({ ok: true });
  }));

  app.get('/rate/differences', (req, res) => res.sendFile(require('path').join(__dirname, 'public', 'rate-differences.html')));
  app.get('/api/rate/differences', needDb, auth(async (req, res, rater) => {
    if (!(await gatingRaters()).includes(rater)) return res.status(403).json({ error: 'You are not one of the selected raters.' });
    res.json(await differences(false, rater));
  }));
  app.get('/admin/differences', adminAuth, (req, res) => res.sendFile(require('path').join(__dirname, 'public', 'rate-differences.html')));
  app.get('/api/admin/differences', adminAuth, needDb, wrap(async (req, res) => res.json(await differences(true, null))));

  // ── admin ──
  app.get('/api/admin/rating-config', adminAuth, needDb, wrap(async (req, res) => {
    const pool = await buildPool(), sample = await getSample(pool), calib = calibrationItems(pool, sample), r2 = await round2Open();
    const users = (await DB.query(`SELECT u.username, u.created_at,
        (SELECT count(*)::int FROM ideagit_ratings r WHERE r.rater = u.username AND r.phase = 'calibration') AS n_calibration,
        (SELECT count(*)::int FROM ideagit_ratings r WHERE r.rater = u.username AND r.phase = 'main') AS n_main
      FROM ideagit_rater_users u ORDER BY u.username`)).rows;
    const have = new Set(users.map(u => u.username));
    const legacy = (await DB.query(`SELECT rater, count(*)::int AS n FROM ideagit_ratings GROUP BY rater ORDER BY rater`)).rows.filter(r => !have.has(r.rater));
    const active = await activeRaters(), raters = await gatingRaters();
    const locked = await sampleLocked(), T = () => ({ originality: 0, effectiveness: 0, final_sig: 0, branch_div: 0 });
    const by = {}, types = { all: T(), first: T() }, row = c => (by[c] = by[c] || { cond: c, name: COND_NAME[c] || c, ideasAll: 0, ideasFirst: 0, qAll: 0, qFirst: 0 });
    pool.forEach(i => { const r = row(i.cond); if (i.measure === 'quality') r.ideasAll++; questionsOf(i).forEach(m => { r.qAll++; types.all[m]++; }); });
    calib.forEach(i => { const r = row(i.cond); if (i.measure === 'quality') r.ideasFirst++; questionsOf(i).forEach(m => { r.qFirst++; types.first[m]++; }); });
    const summary = Object.values(by), total = summary.reduce((a, r) => ({ ideasAll: a.ideasAll + r.ideasAll, ideasFirst: a.ideasFirst + r.ideasFirst, qAll: a.qAll + r.qAll, qFirst: a.qFirst + r.qFirst }), { ideasAll: 0, ideasFirst: 0, qAll: 0, qFirst: 0 });
    const phase = r2 ? 'main' : 'calibration', set = r2 ? pool : calib, rows = await DB.getRatings(null, phase);
    const progress = raters.map(r => ({ rater: r, ...progressOf(set, rows.filter(x => x.rater === r)) }));
    res.json({ users, legacy, active, round2Open: r2, phase, summary, total, types, sampleLocked: locked, sampleWarning: locked && summary.some(r => r.ideasAll > 0 && r.ideasFirst === 0) ? 'Rating has started, so the first 20% no longer follows the selection: some condition has no idea in it.' : '',
      teams: await Teams.listTeamsForRating(), selectedTeams: await DB.getCfg('ratingTeams', []),
      progress, calibrationItems: calib.length, poolItems: pool.length, ratersCounted: raters });
  }));
  app.post('/api/admin/rater-users', adminAuth, needDb, wrap(async (req, res) => {
    const username = String((req.body || {}).username || '').trim().slice(0, 60), password = String((req.body || {}).password || '');
    if (!username || /[\s]{2,}/.test(username)) return res.status(400).json({ error: 'Enter a username.' });
    if (password.length < 4) return res.status(400).json({ error: 'The password must have at least 4 characters.' });
    await setUser(username, password); await DB.touchRater(username); res.json({ ok: true });
  }));
  app.post('/api/admin/rater-users/delete', adminAuth, needDb, wrap(async (req, res) => {
    await DB.query('DELETE FROM ideagit_rater_users WHERE username = $1', [String((req.body || {}).username || '')]); res.json({ ok: true });
  }));
  // deletes every rating of one rater (both rounds); the login stays. Once nobody has round-1 ratings any more, the 20% can be redrawn.
  app.post('/api/admin/rater-data/delete', adminAuth, needDb, wrap(async (req, res) => {
    const name = String((req.body || {}).username || ''); if (!name) return res.status(400).json({ error: 'username is required.' });
    const n = (await DB.query('DELETE FROM ideagit_ratings WHERE rater = $1', [name])).rowCount;
    if (!(await accounts()).includes(name)) await DB.query('DELETE FROM ideagit_raters WHERE name = $1', [name]);   // an old name without a login disappears from the lists too
    invalidate(); res.json({ ok: true, deleted: n, sampleLocked: await sampleLocked() });
  }));
  app.post('/api/admin/rating-config', adminAuth, needDb, wrap(async (req, res) => {
    const b = req.body || {};
    if ('activeRaters' in b) { if (!Array.isArray(b.activeRaters) || b.activeRaters.some(x => typeof x !== 'string')) return res.status(400).json({ error: 'activeRaters must be a list.' }); await DB.setCfg('activeRaters', b.activeRaters); }
    if ('round2Open' in b) await DB.setCfg('round2Open', b.round2Open === true);
    if ('selectedTeams' in b) { if (!Array.isArray(b.selectedTeams) || b.selectedTeams.some(x => typeof x !== 'string')) return res.status(400).json({ error: 'selectedTeams must be a list.' }); await DB.setCfg('ratingTeams', b.selectedTeams); }
    invalidate(); res.json({ ok: true });
  }));
  app.post('/api/admin/rating-sample/redraw', adminAuth, needDb, wrap(async (req, res) => {
    if (Number((await DB.query(`SELECT count(*)::int AS n FROM ideagit_ratings WHERE phase = 'calibration'`)).rows[0].n) > 0)
      return res.status(409).json({ error: 'Raters have already rated the first 20%, so it can no longer be redrawn.' });
    invalidate(); res.json({ ok: true, ideas: await drawSample(await buildPool()) });
  }));
}

module.exports = { register, activeRaters, invalidate };
