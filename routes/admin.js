const router        = require('express').Router();
const Admin         = require('../models/Admin');
const Employee      = require('../models/Employee');
const Ticket        = require('../models/Ticket');
const BotResolution = require('../models/BotResolution');
const { verifyAdmin } = require('../middleware/auth');

// ── POST /api/admin/broadcast  — Send message to all Slack employees ──────────
router.post('/broadcast', verifyAdmin, async (req, res) => {
  try {
    const { message, urgent = false } = req.body;
    if (!message) return res.status(400).json({ error: 'message required' });

    const slackClient = req.app.locals.slackClient;
    if (!slackClient) return res.status(503).json({ error: 'Slack bot not connected' });

    const employees = await Employee.find({
      slackUserId: { $exists: true, $ne: null },
      isActive: true
    }).select('slackUserId name');

    if (!employees.length) return res.json({ success: true, sent: 0, failed: 0, message: 'No Slack-linked employees found' });

    let sent = 0, failed = 0;
    const emoji     = urgent ? '🚨' : '📢';
    const adminName = req.admin?.name || 'IT Team';

    for (const emp of employees) {
      try {
        await slackClient.chat.postMessage({
          channel: emp.slackUserId,
          text   : `${emoji} IT Helpdesk: ${message}`,
          blocks : [
            { type:'section', text:{ type:'mrkdwn', text: `${emoji} *WIOM IT Helpdesk — Announcement*\n\n${message}` }},
            { type:'context', elements:[{ type:'mrkdwn', text:`_Bheja by: ${adminName} | IT Helpdesk (Slack pe ticket)_` }]}
          ]
        });
        sent++;
      } catch { failed++; }
    }

    console.log(`📢 Broadcast sent: ${sent} success, ${failed} failed`);
    res.json({ success: true, sent, failed, total: employees.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/admin/send-message  — Send Slack DM to one employee ────────────
router.post('/send-message', verifyAdmin, async (req, res) => {
  try {
    const { slackUserId, message, ticketId } = req.body;
    if (!slackUserId || !message) return res.status(400).json({ error: 'slackUserId aur message required hai' });

    const slackClient = req.app.locals.slackClient;
    if (!slackClient) return res.status(503).json({ error: 'Slack bot connected nahi hai' });

    const adminName = req.admin?.name || 'IT Team';
    const ticketRef = ticketId ? ` (Ticket: \`${ticketId}\`)` : '';

    await slackClient.chat.postMessage({
      channel: slackUserId,
      text: `💬 IT Team: ${message}`,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `💬 *WIOM IT Helpdesk — Message${ticketRef}*\n\n${message}` }},
        { type: 'context', elements: [{ type: 'mrkdwn', text: `_Bheja by: ${adminName} · IT Support_` }]}
      ]
    });

    // Save as comment on ticket if ticketId provided
    if (ticketId) {
      await Ticket.findOneAndUpdate(
        { ticketId },
        { $push: { comments: { author: adminName, role: 'admin', message: `[Slack Reply] ${message}`, addedAt: new Date() } } }
      ).catch(() => {});
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/admin/team  — List all admins ────────────────────────────────────
router.get('/team', verifyAdmin, async (req, res) => {
  try {
    const admins = await Admin.find({}).select('-passwordHash').sort({ createdAt: 1 });
    res.json({ admins });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/admin/team  — Create new admin ──────────────────────────────────
router.post('/team', verifyAdmin, async (req, res) => {
  try {
    if (req.admin.role !== 'superadmin')
      return res.status(403).json({ error: 'Only superadmin can create admins' });

    const { username, password, name, email, role = 'admin' } = req.body;
    if (!username || !password || !name || !email)
      return res.status(400).json({ error: 'username, password, name, email required' });

    const admin = new Admin({ username, passwordHash: password, name, email, role });
    await admin.save();
    res.status(201).json({ success: true, admin: { username: admin.username, name: admin.name, role: admin.role } });
  } catch (err) {
    if (err.code === 11000) return res.status(400).json({ error: 'Username already exists' });
    res.status(500).json({ error: err.message });
  }
});

// ── PATCH /api/admin/team/:username  — Toggle active / change role ────────────
router.patch('/team/:username', verifyAdmin, async (req, res) => {
  try {
    if (req.admin.role !== 'superadmin')
      return res.status(403).json({ error: 'Only superadmin can modify admins' });

    // BUG-8 fix: explicit allowlist — prevent mass-assignment of passwordHash, _id, etc.
    const { role, isActive, name, email } = req.body;
    const update = {};
    if (role      !== undefined) update.role     = role;
    if (isActive  !== undefined) update.isActive = isActive;
    if (name      !== undefined) update.name     = name;
    if (email     !== undefined) update.email    = email;
    if (!Object.keys(update).length)
      return res.status(400).json({ error: 'No valid fields to update' });

    const admin = await Admin.findOneAndUpdate(
      { username: req.params.username },
      { $set: update },
      { new: true }
    ).select('-passwordHash');
    if (!admin) return res.status(404).json({ error: 'Admin not found' });
    res.json({ success: true, admin });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/admin/charts  — Analytics data for dashboard ─────────────────────
router.get('/charts', verifyAdmin, async (req, res) => {
  try {
    // BUG-14 fix: single aggregation instead of 7 sequential countDocuments calls
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600000);
    const IST_OFFSET_MS = 5.5 * 3600000;
    const trendRaw = await Ticket.aggregate([
      { $match: { createdAt: { $gte: sevenDaysAgo } } },
      { $project: {
          // Convert to IST date string (UTC + 5:30)
          day: { $dateToString: { format: '%Y-%m-%d', date: { $add: ['$createdAt', IST_OFFSET_MS] } } }
      }},
      { $group: { _id: '$day', count: { $sum: 1 } } },
      { $sort: { _id: 1 } }
    ]);
    const countByDay = Object.fromEntries(trendRaw.map(r => [r._id, r.count]));

    const trendLabels = [], trendData = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(Date.now() - i * 24 * 3600000);
      // Day label in IST
      const istDate = new Date(d.getTime() + IST_OFFSET_MS);
      const key = istDate.toISOString().slice(0, 10); // YYYY-MM-DD in IST
      trendData.push(countByDay[key] || 0);
      trendLabels.push(d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }));
    }

    // Category breakdown
    const catRaw = await Ticket.aggregate([
      { $group: { _id: '$category', count: { $sum: 1 } } },
      { $sort: { count: -1 } }
    ]);

    // Priority of open tickets
    const priRaw = await Ticket.aggregate([
      { $match: { status: { $in: ['Open', 'In Progress'] } } },
      { $group: { _id: '$priority', count: { $sum: 1 } } }
    ]);

    // Average resolution time (hours)
    const resTime = await Ticket.aggregate([
      { $match: { resolvedAt: { $exists: true } } },
      { $project: { hours: { $divide: [{ $subtract: ['$resolvedAt', '$createdAt'] }, 3600000] } } },
      { $group: { _id: null, avg: { $avg: '$hours' } } }
    ]);

    // CSAT (avg rating)
    const csat = await Ticket.aggregate([
      { $match: { userRating: { $exists: true, $gt: 0 } } },
      { $group: { _id: null, avg: { $avg: '$userRating' }, count: { $sum: 1 } } }
    ]);

    // Top 5 reporters
    const topReporters = await Ticket.aggregate([
      { $group: { _id: '$empName', count: { $sum: 1 } } },
      { $sort: { count: -1 } }, { $limit: 5 }
    ]);

    res.json({
      trend          : { labels: trendLabels, data: trendData },
      categories     : catRaw.map(c => ({ label: c._id || 'Other', value: c.count })),
      priorities     : priRaw.map(p => ({ label: p._id, value: p.count })),
      avgResolutionHrs: Math.round((resTime[0]?.avg || 0) * 10) / 10,
      avgRating      : Math.round((csat[0]?.avg || 0) * 10) / 10,
      ratingCount    : csat[0]?.count || 0,
      topReporters   : topReporters.map(r => ({ name: r._id, count: r.count }))
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/admin/keka-sync  — Sync employees from Keka HRMS ───────────────
router.post('/keka-sync', verifyAdmin, async (req, res) => {
  try {
    const clientId     = process.env.KEKA_CLIENT_ID     || 'ba5e016d-b4ae-4760-8ce8-13f0161badfe';
    const clientSecret = process.env.KEKA_CLIENT_SECRET || 'A6hO1Q3Oym5RLVoAlr3r';
    const apiKey       = process.env.KEKA_API_KEY       || 'txHdWdKQtRw2lkOjg0YaqQeFeTRZuU-luZbj9IdfEGA=';
    const KEKA_BASE    = 'https://omniainformation.keka.com';

    // Step 1: Get OAuth2 access token from Keka auth server
    const tokenRes = await fetch('https://login.keka.com/connect/token', {
      method : 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body   : new URLSearchParams({
        grant_type   : 'kekaapi',
        client_id    : clientId,
        client_secret: clientSecret,
        scope        : 'kekaapi',
        api_key      : apiKey,
      }),
    });
    if (!tokenRes.ok) {
      const errBody = await tokenRes.text().catch(() => '');
      return res.status(502).json({ error: `Keka token error ${tokenRes.status}: ${errBody.substring(0, 200)}` });
    }
    const tokenJson = await tokenRes.json();
    const access_token = tokenJson.access_token;
    if (!access_token) {
      return res.status(502).json({ error: 'Keka token response mein access_token nahi mila' });
    }

    // Step 2: Fetch ALL employees from Keka (all pages)
    let employees = [], page = 1;
    while (true) {
      const r = await fetch(`${KEKA_BASE}/api/v1/hris/employees?pageNumber=${page}&pageSize=200`, {
        headers: { 'Authorization': `Bearer ${access_token}`, 'Accept': 'application/json' }
      });
      if (!r.ok) { const e = await r.text().catch(() => ''); return res.status(502).json({ error: `Keka API ${r.status}: ${e.substring(0, 200)}` }); }
      const d = await r.json();
      if (!d.succeeded || !d.data?.length) break;
      employees = employees.concat(d.data);
      if (page >= d.totalPages) break;
      page++;
    }

    let synced = 0, errors = 0;
    const errorDetails = [];

    for (const ke of employees) {
      try {
        if (!ke.employeeNumber || ke.employeeNumber === '01') continue;

        const email = ke.email?.toLowerCase();
        if (!email) continue;

        // Core fields
        const set = {
          empId   : String(ke.employeeNumber),
          name    : ke.displayName || `${ke.firstName} ${ke.lastName}`.trim(),
          email,
          isActive: ke.employmentStatus === 0,
        };
        // Extra fields from Keka (defensive: handles different Keka field shapes).
        // Only set when Keka actually returns a value, so we never blank out
        // manually-entered data (e.g. floor) with empty strings.
        // Keka HRIS sends the department inside `groups` (one entry per group
        // type), not as `department`. groupType codes seen from Keka:
        // 1 = business unit, 2 = department, 3 = location, 5 = pay group,
        // 9 = legal entity.
        const KEKA_GROUP = { department: 2, location: 3 };
        const groupOf = (type) => (Array.isArray(ke.groups) ? ke.groups : []).find(g => Number(g?.groupType) === type);
        const deptGroup = groupOf(KEKA_GROUP.department);
        const dept  = ke.department?.title || ke.department?.name || (typeof ke.department === 'string' ? ke.department : '')
                    || deptGroup?.title || deptGroup?.name || '';
        const desig = ke.jobTitle?.title   || ke.jobTitle?.name   || (typeof ke.jobTitle   === 'string' ? ke.jobTitle   : '') || '';
        const phone = ke.mobilePhone || ke.workPhone || ke.phoneNumber || ke.phone || '';
        const loc   = ke.location?.name || ke.location?.title || (typeof ke.location === 'string' ? ke.location : '')
                    || groupOf(KEKA_GROUP.location)?.title || ke.city || '';
        const mgr   = ke.reportingManager || ke.reportingTo || ke.reportsTo || ke.manager || {};
        const mgrName = mgr?.name || mgr?.displayName || mgr?.fullName || '';
        const mgrId   = mgr?.employeeNumber || mgr?.empNumber || mgr?.employeeId || '';
        if (dept)    set.department  = dept;
        if (desig)   set.designation = desig;
        if (phone)   set.phone       = phone;
        if (loc)     set.location    = loc;
        if (mgrName) set.managerName = mgrName;
        if (mgrId)   set.managerId   = String(mgrId).toUpperCase();

        await Employee.findOneAndUpdate(
          { empId: String(ke.employeeNumber) },
          { $set: set },
          { upsert: true, new: true }
        );
        synced++;
      } catch (e) { errors++; errorDetails.push(e.message); }
    }

    // Second pass: resolve managerSlackId using managerId → Employee.slackUserId
    let managerLinked = 0;
    const empsWithMgr = await Employee.find({ managerId: { $exists: true, $ne: '' } }).lean();
    for (const emp of empsWithMgr) {
      const mgr = await Employee.findOne({ empId: emp.managerId }).select('slackUserId name').lean();
      if (mgr?.slackUserId) {
        await Employee.updateOne({ _id: emp._id }, { managerSlackId: mgr.slackUserId, managerName: mgr.name });
        managerLinked++;
      }
    }

    // _debug: field names Keka actually returned (helps confirm/adjust the mapping above).
    const _sample = employees[0] || {};
    const _debug = {
      kekaFields: Object.keys(_sample),
      departmentShape: _sample.department ?? null,
      groupsShape    : _sample.groups ?? null,
      jobTitleShape  : _sample.jobTitle ?? null,
      managerShape   : _sample.reportingManager ?? _sample.reportingTo ?? _sample.reportsTo ?? _sample.manager ?? null,
    };
    res.json({ success: true, synced, errors, total: employees.length, managerLinked, _debug });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/admin/import-managers — Bulk import manager data from Excel JSON
router.post('/import-managers', verifyAdmin, async (req, res) => {
  try {
    const { managers } = req.body; // [{ empId, managerId, managerName }]
    if (!Array.isArray(managers) || managers.length === 0)
      return res.status(400).json({ error: 'managers array required' });

    let updated = 0, skipped = 0;
    for (const { empId, managerId, managerName } of managers) {
      if (!empId || !managerId) { skipped++; continue; }
      const result = await Employee.findOneAndUpdate(
        { empId: empId.toString().toUpperCase() },
        { $set: { managerId: managerId.toString().toUpperCase(), managerName } },
        { new: true }
      );
      if (result) updated++; else skipped++;
    }

    // Second pass: resolve managerSlackId
    let linked = 0;
    const empsWithMgr = await Employee.find({ managerId: { $exists: true, $ne: '' } }).lean();
    for (const emp of empsWithMgr) {
      const mgr = await Employee.findOne({ empId: emp.managerId }).select('slackUserId name').lean();
      if (mgr?.slackUserId) {
        await Employee.updateOne({ _id: emp._id }, { $set: { managerSlackId: mgr.slackUserId, managerName: mgr.name } });
        linked++;
      }
    }

    res.json({ success: true, updated, skipped, linked, total: managers.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/admin/import-laptops — Bulk update laptop data from Keka Excel
router.post('/import-laptops', verifyAdmin, async (req, res) => {
  try {
    const { laptops } = req.body;
    if (!Array.isArray(laptops) || laptops.length === 0)
      return res.status(400).json({ error: 'laptops array required' });
    let updated = 0, skipped = 0;
    for (const { empId, laptop, laptopSN } of laptops) {
      if (!empId || !laptop) { skipped++; continue; }
      const result = await Employee.findOneAndUpdate(
        { empId: empId.toString().toUpperCase() },
        { $set: { laptop, laptopSN } },
        { new: true }
      );
      if (result) updated++; else skipped++;
    }
    res.json({ success: true, updated, skipped, total: laptops.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /api/admin/bot-stats  — Bot effectiveness analytics ──────────────────
router.get('/bot-stats', verifyAdmin, async (req, res) => {
  try {
    const slackSources = ['slack', 'slack-bot', 'slack-emergency', 'slack-ai'];

    const [botResolved, ticketsFromSlack, ticketsResolved, ticketsOpen, topResolvers] = await Promise.all([
      BotResolution.countDocuments(),
      Ticket.countDocuments({ source: { $in: slackSources } }),
      Ticket.countDocuments({ source: { $in: slackSources }, status: { $in: ['Resolved', 'Closed'] } }),
      Ticket.countDocuments({ source: { $in: slackSources }, status: { $in: ['Open', 'In Progress'] } }),
      BotResolution.aggregate([
        { $group: { _id: '$empName', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 5 },
      ]),
    ]);

    const totalInteractions = botResolved + ticketsFromSlack;
    const botPct    = totalInteractions ? Math.round((botResolved    / totalInteractions) * 100) : 0;
    const ticketPct = totalInteractions ? Math.round((ticketsFromSlack / totalInteractions) * 100) : 0;

    // Daily trend — last 7 days for bot resolutions
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600000);
    const IST = 5.5 * 3600000;
    const dailyBot = await BotResolution.aggregate([
      { $match: { resolvedAt: { $gte: sevenDaysAgo } } },
      { $project: { day: { $dateToString: { format: '%Y-%m-%d', date: { $add: ['$resolvedAt', IST] } } } } },
      { $group: { _id: '$day', count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]);
    const dailyTickets = await Ticket.aggregate([
      { $match: { createdAt: { $gte: sevenDaysAgo }, source: { $in: slackSources } } },
      { $project: { day: { $dateToString: { format: '%Y-%m-%d', date: { $add: ['$createdAt', IST] } } } } },
      { $group: { _id: '$day', count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]);

    const botByDay    = Object.fromEntries(dailyBot.map(r => [r._id, r.count]));
    const ticketByDay = Object.fromEntries(dailyTickets.map(r => [r._id, r.count]));
    const trendLabels = [], trendBot = [], trendTickets = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(Date.now() - i * 24 * 3600000);
      const key = new Date(d.getTime() + IST).toISOString().slice(0, 10);
      trendLabels.push(d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', timeZone: 'Asia/Kolkata' }));
      trendBot.push(botByDay[key] || 0);
      trendTickets.push(ticketByDay[key] || 0);
    }

    res.json({
      totalInteractions,
      botResolved, botPct,
      ticketsFromSlack, ticketPct,
      ticketsResolved, ticketsOpen,
      topResolvers: topResolvers.map(r => ({ name: r._id || 'Unknown', count: r.count })),
      trend: { labels: trendLabels, bot: trendBot, tickets: trendTickets },
    });
  } catch (err) {
    res.status(500).json({ error: 'Internal error' });
  }
});

// ── GET /api/admin/laptops — All employees with laptop + S/N ─────────────────
router.get('/laptops', verifyAdmin, async (req, res) => {
  try {
    const employees = await Employee.find({}, 'empId name email laptop laptopSN isActive').sort({ name: 1 });
    res.json({ total: employees.length, employees });
  } catch (err) {
    res.status(500).json({ error: 'Internal error' });
  }
});

// ── GET /api/admin/tickets/export — Download all tickets as CSV ──────────────
router.get('/tickets/export', verifyAdmin, async (req, res) => {
  try {
    const { status, from, to } = req.query;
    const filter = {};
    if (status) filter.status = status;
    if (from || to) {
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = new Date(from);
      if (to)   filter.createdAt.$lte = new Date(to + 'T23:59:59Z');
    }
    const tickets = await Ticket.find(filter).sort({ createdAt: -1 }).limit(5000);

    const escape = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['Ticket ID','Employee','Email','Category','Priority','Status','Description','Laptop','S/N','Created At','Resolved At'];
    const rows = tickets.map(t => [
      t.ticketId, t.empName, t.empEmail, t.category, t.priority, t.status,
      t.description, t.laptop || '', t.laptopSN || '',
      t.createdAt ? new Date(t.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '',
      t.resolvedAt ? new Date(t.resolvedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : ''
    ].map(escape).join(','));

    const csv = [header.join(','), ...rows].join('\r\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="tickets-${new Date().toISOString().slice(0,10)}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: 'Internal error' });
  }
});

// ── GET /api/admin/pending-summary — Live ticket counts by status ────────────
router.get('/pending-summary', verifyAdmin, async (req, res) => {
  try {
    const [counts, critical, slaBreached] = await Promise.all([
      Ticket.aggregate([
        { $match: { status: { $in: ['Open', 'In Progress', 'Waiting'] } } },
        { $group: { _id: '$status', count: { $sum: 1 } } }
      ]),
      Ticket.countDocuments({ status: { $in: ['Open', 'In Progress'] }, priority: 'Critical' }),
      Ticket.countDocuments({ status: { $in: ['Open', 'In Progress'] }, slaBreached: true })
    ]);

    const byStatus = { Open: 0, 'In Progress': 0, Waiting: 0 };
    counts.forEach(c => { byStatus[c._id] = c.count; });
    const totalPending = byStatus.Open + byStatus['In Progress'] + byStatus.Waiting;

    res.json({ totalPending, byStatus, critical, slaBreached });
  } catch (err) {
    res.status(500).json({ error: 'Internal error' });
  }
});

module.exports = router;
