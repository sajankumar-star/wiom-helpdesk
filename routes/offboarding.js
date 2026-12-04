const router      = require('express').Router();
const mongoose    = require('mongoose');
const Employee    = require('../models/Employee');
const Offboarding = require('../models/Offboarding');
const { verifyAdmin } = require('../middleware/auth');
const exitSvc     = require('../services/offboarding');

const STEPS = ['gmail', 'slack', 'laptop'];
const isFinal = (s) => s === 'Done' || s === 'Skipped';

// Load case by :id (404 if missing / bad id)
const loadCase = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ error: 'Exit case not found' }); return null; }
  const ob = await Offboarding.findById(req.params.id);
  if (!ob) { res.status(404).json({ error: 'Exit case not found' }); return null; }
  return ob;
};

// All 3 steps done → case Completed + employee inactive
const finalizeIfDone = async (ob) => {
  if (ob.status === 'Completed') return;
  if (STEPS.every(s => isFinal(ob[s].status))) {
    ob.status      = 'Completed';
    ob.completedAt = new Date();
    await Employee.updateOne({ empId: ob.empId }, { $set: { isActive: false } });
  }
};

const markStep = (ob, step, { status, mode, by, error, note }) => {
  ob[step] = { status, mode, at: new Date(), by, error: error || undefined, note: note || ob[step].note };
};

// Run one auto step (gmail / slack) against the API, record result on the case
const runAuto = async (ob, step, by) => {
  try {
    if (step === 'gmail') {
      await exitSvc.suspendGoogleUser(ob.email);
    } else {
      const r = await exitSvc.deactivateSlackUser({ slackUserId: ob.slackUserId, email: ob.email });
      ob.slackUserId = r.slackUserId;
    }
    markStep(ob, step, { status: 'Done', mode: 'auto', by });
  } catch (err) {
    markStep(ob, step, { status: 'Failed', mode: 'auto', by, error: err.message });
  }
};

// ── GET /api/offboarding/integrations — kaunsa API configured hai ────────────
router.get('/integrations', verifyAdmin, (req, res) => {
  res.json(exitSvc.integrationStatus());
});

// ── GET /api/offboarding — List exit cases ───────────────────────────────────
router.get('/', verifyAdmin, async (req, res) => {
  try {
    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    const cases = await Offboarding.find(filter).sort({ createdAt: -1 }).limit(500).lean();
    res.json({ cases, total: cases.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/offboarding — Start exit for an employee ───────────────────────
router.post('/', verifyAdmin, async (req, res) => {
  try {
    const { empId, lastWorkingDay, reason } = req.body;
    if (!empId) return res.status(400).json({ error: 'empId required' });

    const emp = await Employee.findOne({ empId: String(empId).toUpperCase() }).lean();
    if (!emp) return res.status(404).json({ error: 'Employee not found' });

    const existing = await Offboarding.findOne({ empId: emp.empId, status: 'In Progress' });
    if (existing) return res.json({ success: true, case: existing, existing: true });

    const ob = await Offboarding.create({
      empId      : emp.empId,
      name       : emp.name,
      email      : emp.email,
      department : emp.department,
      slackUserId: emp.slackUserId,
      laptopModel: emp.laptop,
      laptopSN   : emp.laptopSN,
      lastWorkingDay: lastWorkingDay ? new Date(lastWorkingDay) : undefined,
      reason     : reason || undefined,
      startedBy  : req.admin.name,
    });
    res.status(201).json({ success: true, case: ob });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/offboarding/:id/run-all — Gmail + Slack ek click mein ──────────
router.post('/:id/run-all', verifyAdmin, async (req, res) => {
  try {
    const ob = await loadCase(req, res);
    if (!ob) return;
    const cfg = exitSvc.integrationStatus();
    if (cfg.google && !isFinal(ob.gmail.status)) await runAuto(ob, 'gmail', req.admin.name);
    if (cfg.slack  && !isFinal(ob.slack.status)) await runAuto(ob, 'slack', req.admin.name);
    await finalizeIfDone(ob);
    await ob.save();
    res.json({ success: true, case: ob });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/offboarding/:id/gmail | /slack ─────────────────────────────────
// body.mode: 'auto' (API se band karo) | 'manual' (maine khud kar diya) | 'skip'
router.post('/:id/:step(gmail|slack)', verifyAdmin, async (req, res) => {
  try {
    const ob = await loadCase(req, res);
    if (!ob) return;
    const { step } = req.params;
    const mode = req.body.mode || 'auto';
    const by   = req.admin.name;

    if (mode === 'auto')        await runAuto(ob, step, by);
    else if (mode === 'manual') markStep(ob, step, { status: 'Done',    mode: 'manual', by, note: req.body.note });
    else if (mode === 'skip')   markStep(ob, step, { status: 'Skipped', mode: 'manual', by, note: req.body.note });
    else return res.status(400).json({ error: 'mode must be auto, manual or skip' });

    await finalizeIfDone(ob);
    await ob.save();
    res.json({ success: ob[step].status !== 'Failed', case: ob, error: ob[step].error });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/offboarding/:id/laptop — Laptop + accessories received ─────────
router.post('/:id/laptop', verifyAdmin, async (req, res) => {
  try {
    const ob = await loadCase(req, res);
    if (!ob) return;
    const { condition, charger, bag, mouse, idCard, other, note, mode } = req.body;

    if (mode === 'skip') {
      markStep(ob, 'laptop', { status: 'Skipped', mode: 'manual', by: req.admin.name, note });
    } else {
      if (!condition) return res.status(400).json({ error: 'Laptop condition required' });
      ob.laptopReceived = { condition, charger: !!charger, bag: !!bag, mouse: !!mouse, idCard: !!idCard, other };
      // "Not Returned" = still pending recovery, not done
      const status = condition === 'Not Returned' ? 'Pending' : 'Done';
      markStep(ob, 'laptop', { status, mode: 'manual', by: req.admin.name, note });
    }

    await finalizeIfDone(ob);
    await ob.save();
    res.json({ success: true, case: ob });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ════════════════════════════════════════════════════════════════════
// OM phone agent: suspend Gmail / deactivate Slack for ONE employee.
// Auth: header `x-om-action-key` = env OM_ACTION_KEY (separate from the
// ticket import key). Safety rules, all enforced here on the server:
//  • only suspend/deactivate — never delete
//  • the email must belong to an employee in the portal, and confirmName
//    must match that employee's name (typed by Sajan on the phone)
//  • only the company domain (domain of GOOGLE_ADMIN_EMAIL)
//  • never GOOGLE_ADMIN_EMAIL, never OM_PROTECTED_EMAILS, never a Google admin
//  • at most OM_DAILY_LIMIT people per IST day (default 5)
// Every action is recorded on the employee's exit case (by "OM (phone)").
// ════════════════════════════════════════════════════════════════════
const crypto = require('crypto');
const OM_BY = 'OM (phone)';

function omKeyOk(req) {
  const expected = process.env.OM_ACTION_KEY || '';
  const given    = String(req.get('x-om-action-key') || '');
  if (expected.length < 24 || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
const omGate = (req, res, next) => {
  if (!process.env.OM_ACTION_KEY) return res.status(503).json({ error: 'OM_ACTION_KEY not configured' });
  if (!omKeyOk(req)) return res.status(401).json({ error: 'Invalid OM key' });
  next();
};
const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Why this email may not be touched by OM (null = allowed)
const omBlockReason = (email) => {
  const admin  = String(process.env.GOOGLE_ADMIN_EMAIL || '').toLowerCase();
  const domain = admin.split('@')[1];
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return 'Email sahi nahi hai';
  if (!domain) return 'GOOGLE_ADMIN_EMAIL set nahi hai, company domain pata nahi';
  if (email.split('@')[1] !== domain) return `Sirf @${domain} wale account band ho sakte hain`;
  if (email === admin) return 'Admin ka apna account band nahi hoga';
  const prot = String(process.env.OM_PROTECTED_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
  if (prot.includes(email)) return 'Ye account protected list mein hai';
  return null;
};

const istDayStart = () => {
  const ist = new Date(Date.now() + 330 * 60000);
  ist.setUTCHours(0, 0, 0, 0);
  return new Date(ist.getTime() - 330 * 60000);
};
const omCountToday = () => {
  const since = istDayStart();
  return Offboarding.countDocuments({ $or: [
    { 'gmail.by': OM_BY, 'gmail.at': { $gte: since } },
    { 'slack.by': OM_BY, 'slack.at': { $gte: since } },
  ] });
};

const findEmployeeByEmail = (email) =>
  Employee.findOne({ email: new RegExp('^' + escRe(email) + '$', 'i') }).lean();

// ── GET /api/offboarding/om/check?email= — what would happen (no changes) ────
router.get('/om/check', omGate, async (req, res) => {
  try {
    const email = String(req.query.email || '').trim().toLowerCase();
    const block = omBlockReason(email);
    const emp   = block ? null : await findEmployeeByEmail(email);
    const ob    = emp ? await Offboarding.findOne({ empId: emp.empId }).sort({ createdAt: -1 }).lean() : null;
    const limit = Number(process.env.OM_DAILY_LIMIT) || 5;
    res.json({
      integrations: exitSvc.integrationStatus(), blocked: block,
      employee: emp ? { name: emp.name, empId: emp.empId, department: emp.department, isActive: emp.isActive } : null,
      case: ob ? { status: ob.status, gmail: ob.gmail?.status, slack: ob.slack?.status } : null,
      usedToday: await omCountToday(), dailyLimit: limit,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/offboarding/om/suspend — body { email, confirmName, steps } ────
router.post('/om/suspend', omGate, async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const steps = (Array.isArray(req.body?.steps) ? req.body.steps : ['gmail', 'slack']).filter(s => s === 'gmail' || s === 'slack');
    if (!steps.length) return res.status(400).json({ error: 'steps must include gmail and/or slack' });

    const block = omBlockReason(email);
    if (block) return res.status(403).json({ error: block });

    const emp = await findEmployeeByEmail(email);
    if (!emp) return res.status(404).json({ error: 'Ye email portal ke kisi employee ka nahi hai' });
    if (!normName(req.body?.confirmName) || normName(req.body.confirmName) !== normName(emp.name)) {
      return res.status(409).json({ error: `Naam match nahi hua. Portal mein naam: ${emp.name}` });
    }

    let ob = await Offboarding.findOne({ empId: emp.empId, status: 'In Progress' });
    const already = (s) => ob && isFinal(ob[s].status);
    const todo = steps.filter(s => !already(s));
    if (!todo.length) return res.json({ success: true, nothingToDo: true, case: ob });

    const limit = Number(process.env.OM_DAILY_LIMIT) || 5;
    if (await omCountToday() >= limit) return res.status(429).json({ error: `Aaj ki had (${limit} log) poori ho gayi. Kal ya admin dashboard se karo.` });

    // Google admins are never suspended from the phone
    if (todo.includes('gmail') && exitSvc.integrationStatus().google) {
      const g = await exitSvc.getGoogleUser(emp.email);
      if (g.isAdmin || g.isDelegatedAdmin) return res.status(403).json({ error: 'Ye Google admin account hai, phone se band nahi hoga' });
    }

    if (!ob) {
      ob = await Offboarding.create({
        empId: emp.empId, name: emp.name, email: emp.email, department: emp.department,
        slackUserId: emp.slackUserId, laptopModel: emp.laptop, laptopSN: emp.laptopSN,
        reason: 'Other', startedBy: OM_BY,
      });
    }
    const cfg = exitSvc.integrationStatus();
    const result = {};
    for (const s of todo) {
      if ((s === 'gmail' && !cfg.google) || (s === 'slack' && !cfg.slack)) {
        result[s] = 'not configured';
        continue;
      }
      await runAuto(ob, s, OM_BY);
      result[s] = ob[s].status === 'Done' ? 'done' : ('failed: ' + (ob[s].error || ''));
    }
    await finalizeIfDone(ob);
    await ob.save();
    console.log(`📱 OM exit action for ${emp.empId}: ${JSON.stringify(result)}`);
    res.json({ success: Object.values(result).every(v => v === 'done'), result, case: { id: ob._id, status: ob.status, gmail: ob.gmail.status, slack: ob.slack.status } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
