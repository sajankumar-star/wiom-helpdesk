// ════════════════════════════════════════════════════════════════════
// OM App: Sajan's full-screen phone app (installable web app at /om).
//
// Phone (session cookie after the password):
//   POST /api/omapp/login {password}        → sets the om_s cookie (30 days)
//   POST /api/omapp/logout
//   GET  /api/omapp/data                    → { snap, cmds, seen }
//   POST /api/omapp/seen {id, op}           → op view | done | undo (a message leaves the dashboard)
//   POST /api/omapp/cmd {text, kind}        → kind "hukum" waits for "Haan"; "ask" is a read-only question
//   POST /api/omapp/cmd/:id {action, confirmName?}   action approve | reject
// Laptop task (header x-om-action-key = OM_ACTION_KEY):
//   POST /api/omapp/snapshot  {…}           → what the app shows (mail/Slack summary, IT data, …)
//   GET  /api/omapp/agent/cmds              → open commands
//   POST /api/omapp/agent/cmd/:id {status, result, type?, email?, name?, steps?}
// Cloud task (header x-om-cloud-key, or Authorization: Bearer, = the cloud key), runs while the laptop is off:
//   GET  /api/omapp/cloud/status            → { at, src } of the last push
//   POST /api/omapp/cloud/messages {msgs, first, meetings, sec}
//        only these fields change; IT data, vaade, report and commands stay as they are
//
// Settings: OM_APP_PASSWORD (Sajan chooses it, at least 8 characters) and
// OM_ACTION_KEY (already set; also signs the cookie). Changing the password
// logs every phone out. The cloud key (OM_CLOUD_KEY, or derived from
// OM_ACTION_KEY when unset) lets the cloud task send messages; nothing else.
// The app never sends mail/Slack and never suspends anyone by itself: it only
// queues commands, and an account suspend needs the full name typed on the phone.
// ════════════════════════════════════════════════════════════════════
const router    = require('express').Router();
const crypto    = require('crypto');
const mongoose  = require('mongoose');
const rateLimit = require('express-rate-limit');

// ── storage: one small Mongo collection; memory if the database is down ──
const OmAppDoc = mongoose.models.OmAppDoc || mongoose.model('OmAppDoc',
  new mongoose.Schema({ _id: String, data: mongoose.Schema.Types.Mixed, at: Number }, { collection: 'om_app', minimize: false }));
const mem = new Map();
const dbUp = () => mongoose.connection.readyState === 1;
async function getDoc(id) {
  if (dbUp()) { const d = await OmAppDoc.findById(id).lean(); return d ? d.data : null; }
  return mem.get(id) || null;
}
async function putDoc(id, data) {
  if (dbUp()) await OmAppDoc.updateOne({ _id: id }, { $set: { data, at: Date.now() } }, { upsert: true });
  else mem.set(id, data);
}

// ── auth helpers ──
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const secret = () => process.env.OM_ACTION_KEY || '';
const pass   = () => process.env.OM_APP_PASSWORD || '';
const sign = v => crypto.createHmac('sha256', secret()).update(v + '|' + sha(pass()).toString('hex')).digest('base64url');
function cookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
function sessionOk(req) {
  if (secret().length < 24 || pass().length < 8) return false;
  const c = cookies(req).om_s || '';
  const i = c.lastIndexOf('.'); if (i < 0) return false;
  const v = c.slice(0, i), sig = c.slice(i + 1);
  return same(sig, sign(v)) && Number(v.split('.')[0]) > Date.now();
}
function keyOk(req) {
  const k = secret(), g = String(req.get('x-om-action-key') || '');
  return k.length >= 24 && same(g, k);
}
const cookieFlags = req => `Path=/; HttpOnly; SameSite=Strict${req.secure || req.get('x-forwarded-proto') === 'https' ? '; Secure' : ''}`;
function needSession(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!sessionOk(req)) return res.status(401).json({ error: 'login' });
  next();
}
// the cloud key comes from OM_CLOUD_KEY, or else is derived from OM_ACTION_KEY
// (so nothing new has to be set in Railway); it never reveals OM_ACTION_KEY
const cloudKey = () => process.env.OM_CLOUD_KEY
  || (secret().length >= 24 ? crypto.createHmac('sha256', secret()).update('om-cloud-v1').digest('hex') : '');
function cloudOk(req) {
  // the key comes as x-om-cloud-key, or as "Authorization: Bearer <key>" (added by the cloud proxy's network secret)
  const bearer = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const k = cloudKey(), g = String(req.get('x-om-cloud-key') || bearer);
  return k.length >= 24 && k !== secret() && same(g, k);
}
function needCloud(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!cloudOk(req)) return res.status(401).json({ error: 'Invalid cloud key' });
  next();
}
function needKey(req, res, next) {
  if (!keyOk(req)) return res.status(401).json({ error: 'Invalid OM key' });
  next();
}

const clean = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const norm  = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const newId = p => p + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');

async function getCmds() { return (await getDoc('cmds')) || []; }
async function saveCmds(list) {
  const cut = Date.now() - 14 * 864e5;
  const keep = list.filter(c => !['done', 'failed', 'rejected'].includes(c.status) || (c.doneAt || c.at) > cut);
  await putDoc('cmds', keep.slice(-80));
}

// ── login ──
const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Bahut baar galat password. 15 minute baad try karo.' } });
router.post('/login', loginLimit, (req, res) => {
  if (pass().length < 8 || secret().length < 24) return res.status(503).json({ error: 'OM_APP_PASSWORD Railway mein set nahi hai' });
  if (!same(sha(req.body?.password || ''), sha(pass()))) return res.status(401).json({ error: 'Password galat hai' });
  const v = `${Date.now() + 30 * 864e5}.${crypto.randomBytes(9).toString('base64url')}`;
  res.set('Set-Cookie', `om_s=${v}.${sign(v)}; Max-Age=${30 * 86400}; ${cookieFlags(req)}`);
  res.json({ ok: true });
});
router.post('/logout', (req, res) => {
  res.set('Set-Cookie', `om_s=; Max-Age=0; ${cookieFlags(req)}`);
  res.json({ ok: true });
});

// ── phone ──
router.get('/data', needSession, async (req, res) => {
  try { res.json({ snap: await getDoc('snapshot'), cmds: (await getCmds()).slice(-40), seen: (await getDoc('seen')) || {} }); }
  catch (e) { res.status(500).json({ error: 'data: ' + e.message }); }
});

// which messages Sajan has opened or cleared, so a handled one leaves the dashboard
// on every device: { "<msg id>": { n: times opened, done: true|undefined, at } }
router.post('/seen', needSession, async (req, res) => {
  const id = clean(req.body?.id, 120), op = req.body?.op;
  if (!id || !['view', 'done', 'undo'].includes(op)) return res.status(400).json({ error: 'id and op required' });
  const seen = (await getDoc('seen')) || {};
  const e = seen[id] || { n: 0 };
  if (op === 'view') e.n = (e.n || 0) + 1;
  if (op === 'done') e.done = true;
  if (op === 'undo') { e.done = false; e.n = 0; }
  e.at = Date.now(); seen[id] = e;
  const cut = Date.now() - 10 * 864e5;   // keep 10 days, at most 500 entries
  const keep = Object.entries(seen).filter(([, v]) => v.at > cut).sort((a, b) => b[1].at - a[1].at).slice(0, 500);
  const out = Object.fromEntries(keep);
  await putDoc('seen', out);
  res.json({ ok: true, seen: out });
});

router.post('/cmd', needSession, async (req, res) => {
  const text = clean(req.body?.text, 600);
  const kind = req.body?.kind === 'ask' ? 'ask' : 'hukum';
  if (!text) return res.status(400).json({ error: 'text required' });
  const list = await getCmds();
  if (list.filter(c => ['waiting', 'approved', 'confirm'].includes(c.status)).length >= 30) return res.status(429).json({ error: 'Pehle ke kaam baaki hain' });
  // a question is read-only, so it goes straight to the laptop; a command waits for "Haan"
  const item = { id: newId(kind === 'ask' ? 'q' : 'c'), kind, text, status: kind === 'ask' ? 'approved' : 'waiting', at: Date.now() };
  list.push(item); await saveCmds(list);
  res.json({ ok: true, item });
});

router.post('/cmd/:id', needSession, async (req, res) => {
  const list = await getCmds();
  const c = list.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: 'not found' });
  const action = req.body?.action;
  if (action === 'reject') {
    if (!['waiting', 'confirm'].includes(c.status)) return res.status(409).json({ error: 'ab nahi badal sakta' });
    c.status = 'rejected'; c.result = 'Aapne mana kiya'; c.doneAt = Date.now();
  } else if (action === 'approve') {
    if (c.type === 'exit') {
      if (c.status !== 'confirm') return res.status(409).json({ error: 'ab nahi badal sakta' });
      const name = clean(req.body?.confirmName, 120);
      if (!name || norm(name) !== norm(c.name)) return res.status(400).json({ error: 'Poora naam theek se likho' });
      const steps = (Array.isArray(req.body?.steps) ? req.body.steps : c.steps || []).filter(s => s === 'gmail' || s === 'slack');
      if (!steps.length) return res.status(400).json({ error: 'Gmail ya Slack chuno' });
      c.confirmName = name; c.steps = steps;
    } else if (c.status !== 'waiting') return res.status(409).json({ error: 'ab nahi badal sakta' });
    c.status = 'approved'; c.okAt = Date.now();
  } else return res.status(400).json({ error: 'action?' });
  await saveCmds(list);
  res.json({ ok: true, item: c });
});

// ── laptop task ──
router.post('/snapshot', needKey, async (req, res) => {
  const s = req.body;
  if (!s || typeof s !== 'object' || Array.isArray(s)) return res.status(400).json({ error: 'object required' });
  if (JSON.stringify(s).length > 4e6) return res.status(413).json({ error: 'too big' });
  s.at = Number(s.at) || Date.now();
  s.src = 'laptop';
  if (s.keepIt) {   // the laptop did not rebuild IT data this run: keep the last one
    const old = await getDoc('snapshot');
    if (old && old.it) s.it = old.it;
    s.itAt = (old && (old.itAt || old.at)) || 0;
    delete s.keepIt;
  } else s.itAt = s.at;
  await putDoc('snapshot', s);
  res.json({ ok: true, at: s.at });
});

// ── cloud task: messages only (the laptop may be off) ──
router.get('/cloud/status', needCloud, async (req, res) => {
  const s = (await getDoc('snapshot')) || {};
  res.json({ at: s.at || 0, src: s.src || 'laptop' });
});

const CLOUD_CAT = ['urgent', 'reply', 'fyi', 'done'];
const httpsLink = v => { const l = clean(v, 500); return /^https:\/\//.test(l) ? l : undefined; };
const msTime = v => { const n = Number(v); return n > 1e12 && n < Date.now() + 864e5 ? n : 0; };
router.post('/cloud/messages', needCloud, async (req, res) => {
  const b = req.body;
  if (!b || typeof b !== 'object' || !Array.isArray(b.msgs)) return res.status(400).json({ error: 'msgs required' });
  if (JSON.stringify(b).length > 5e5) return res.status(413).json({ error: 'too big' });
  const msgs = b.msgs.slice(0, 80).map(m => ({
    id: clean(m.id, 120), src: m.src === 'slack' ? 'slack' : 'gmail', who: clean(m.who, 80),
    subj: clean(m.subj, 160), line: clean(m.line, 300), cat: CLOUD_CAT.includes(m.cat) ? m.cat : 'fyi',
    at: msTime(m.at), link: httpsLink(m.link),
  })).filter(m => m.id && (m.who || m.line));
  const f = b.first && typeof b.first === 'object' ? b.first : null;
  const old = (await getDoc('snapshot')) || {};
  const s = {
    ...old,
    msgs,
    first: f ? { who: clean(f.who, 80), what: clean(f.what, 300), src: f.src === 'slack' ? 'slack' : 'gmail' } : null,
    meetings: (Array.isArray(b.meetings) ? b.meetings : []).slice(0, 20).map(x => ({ title: clean(x.title, 160), at: msTime(x.at) })).filter(x => x.title && x.at),
    sec: (Array.isArray(b.sec) ? b.sec : []).slice(0, 20).map(x => ({ subj: clean(x.subj, 200), at: msTime(x.at) })).filter(x => x.subj),
    at: Date.now(), src: 'cloud', itAt: old.itAt || old.at || 0,
  };
  delete s.brief;   // the laptop's brief would be older than these messages
  await putDoc('snapshot', s);
  res.json({ ok: true, at: s.at, msgs: msgs.length });
});

router.get('/agent/cmds', needKey, async (req, res) => {
  res.json({ cmds: (await getCmds()).filter(c => ['waiting', 'approved', 'confirm', 'running'].includes(c.status)) });
});

router.post('/agent/cmd/:id', needKey, async (req, res) => {
  const list = await getCmds();
  const c = list.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  const st = b.status;
  if (!['running', 'done', 'failed', 'rejected', 'confirm'].includes(st)) return res.status(400).json({ error: 'status?' });
  // the laptop may turn a plain command into an exit card, never approve one itself
  if (st === 'confirm') {
    if (!b.email || !b.name) return res.status(400).json({ error: 'email and name required' });
    c.type = 'exit'; c.email = clean(b.email, 120).toLowerCase(); c.name = clean(b.name, 120);
    c.steps = (Array.isArray(b.steps) ? b.steps : ['gmail', 'slack']).filter(s => s === 'gmail' || s === 'slack');
  }
  c.status = st;
  if (b.result != null) c.result = String(b.result).replace(/\r/g, '').trim().slice(0, 1500);
  if (['done', 'failed', 'rejected'].includes(st)) c.doneAt = Date.now();
  await saveCmds(list);
  res.json({ ok: true });
});

module.exports = router;
