const Employee = require('../models/Employee');

// Sync employees from Keka HRMS into the portal (upsert by Keka employee
// number). Used by POST /api/admin/keka-sync and by the weekly server cron.
// Never blanks fields Keka leaves empty and never touches laptop data.
async function syncKeka() {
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
      throw new Error(`Keka token error ${tokenRes.status}: ${errBody.substring(0, 200)}`);
    }
    const tokenJson = await tokenRes.json();
    const access_token = tokenJson.access_token;
    if (!access_token) {
      throw new Error('Keka token response mein access_token nahi mila');
    }

    // Step 2: Fetch ALL employees from Keka (all pages)
    let employees = [], page = 1;
    while (true) {
      const r = await fetch(`${KEKA_BASE}/api/v1/hris/employees?pageNumber=${page}&pageSize=200`, {
        headers: { 'Authorization': `Bearer ${access_token}`, 'Accept': 'application/json' }
      });
      if (!r.ok) { const e = await r.text().catch(() => ''); throw new Error(`Keka API ${r.status}: ${e.substring(0, 200)}`); }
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
    return { success: true, synced, errors, total: employees.length, managerLinked, errorDetails: errorDetails.slice(0, 20), _debug };
}

module.exports = { syncKeka };
