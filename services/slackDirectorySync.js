const Employee = require('../models/Employee');

// Weekly Slack directory sync — keeps off-roll / non-Keka people in the portal.
//
// For every real Slack member (no bots, no Slack-owned accounts):
//  • someone already in the portal with the same email  → only fill in a
//    missing slackUserId (Keka stays the source of truth for Keka people);
//  • someone NOT in the portal (off-roll, contractors, third-party payroll)
//    → create them with their email as the Emp ID (uppercase, like Keka IDs
//    are stored) so tickets can be linked to a real person.
//  • someone whose Slack name matches an active Keka employee (different
//    email) → link Slack to that Keka record, no duplicate;
// Deactivated Slack members whose record uses an email ID are set inactive.
// Records with a numeric (Keka) Emp ID are never activated/deactivated here.

const SKIP_EMAILS = new Set(['hr@wiom.in', 'test@wiom.in', 'product.team@wiom.in', 'bhai@wiom.in']);
const isKekaId = (id) => /^\d/.test(String(id || ''));
const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');

async function listSlackMembers(client) {
  const members = [];
  let cursor;
  do {
    const r = await client.users.list({ limit: 200, cursor });
    members.push(...(r.members || []));
    cursor = r.response_metadata?.next_cursor || undefined;
  } while (cursor);
  return members;
}

async function syncSlackDirectory(client) {
  if (!client) throw new Error('Slack client not available');
  const members = await listSlackMembers(client);
  const result = { slackMembers: members.length, linked: 0, created: 0, deactivated: 0, skipped: 0, errors: [] };

  const kekaActive = await Employee.find({ empId: /^\d/, isActive: true }).lean();
  const kekaByName = new Map(kekaActive.map(e => [normName(e.name), e]));

  for (const m of members) {
    try {
      const email = String(m.profile?.email || '').trim().toLowerCase();
      if (m.is_bot || m.id === 'USLACKBOT' || m.is_app_user || !email || SKIP_EMAILS.has(email)) { result.skipped++; continue; }
      if (!/@(wiom\.in|i2e1\.com)$/.test(email)) { result.skipped++; continue; }

      const name  = m.profile?.real_name || m.real_name || m.name || email;
      const title = m.profile?.title || '';
      const existing = await Employee.find({ email }).lean();

      if (m.deleted) {
        // Only off-roll (email-ID) records follow Slack's active state.
        const r = await Employee.updateMany(
          { email, empId: { $not: /^\d/ }, isActive: true },
          { $set: { isActive: false } }
        );
        result.deactivated += r.modifiedCount || 0;
        continue;
      }

      if (existing.length) {
        const withoutSlack = existing.filter(e => !e.slackUserId);
        for (const e of withoutSlack) {
          await Employee.updateOne({ _id: e._id }, { $set: { slackUserId: m.id } });
          result.linked++;
        }
        continue;
      }

      // Same person in Keka under a different email (e.g. a ".con"/".ohb"
      // Slack address)? Link Slack to the Keka record instead of creating a
      // duplicate off-roll entry.
      const sameName = kekaByName.get(normName(name));
      if (sameName) {
        if (!sameName.slackUserId) {
          await Employee.updateOne({ _id: sameName._id }, { $set: { slackUserId: m.id } });
          result.linked++;
        }
        result.skipped++;
        continue;
      }

      await Employee.create({
        empId      : email.toUpperCase(),
        name,
        email,
        designation: title,
        slackUserId: m.id,
        isActive   : true,
      });
      result.created++;
    } catch (err) {
      result.errors.push(`${m.id}: ${err.message}`);
    }
  }
  result.errors = result.errors.slice(0, 20);
  return result;
}

module.exports = { syncSlackDirectory, isKekaId };
