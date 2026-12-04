// ════════════════════════════════════════════════════════════════════
// OM phone agent → instant alert on Sajan's iPhone.
// POST /api/om/notify  { title, lines[] }  header x-om-action-key = OM_ACTION_KEY
// The helpdesk Slack bot DMs the admin only (fixed recipient, never a
// channel or anyone else), so the Slack app shows a banner at once.
// Rate-limited to 40 alerts per hour.
// ════════════════════════════════════════════════════════════════════
const router = require('express').Router();
const crypto = require('crypto');

function omKeyOk(req) {
  const expected = process.env.OM_ACTION_KEY || '';
  const given    = String(req.get('x-om-action-key') || '');
  if (expected.length < 24 || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

const sent = [];   // timestamps of recent alerts (in memory)
const clean = (s, n) => String(s || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);

router.post('/notify', async (req, res) => {
  if (!process.env.OM_ACTION_KEY) return res.status(503).json({ error: 'OM_ACTION_KEY not configured' });
  if (!omKeyOk(req)) return res.status(401).json({ error: 'Invalid OM key' });

  // Use the running bot if there is one; otherwise (SLACK_DISABLED stops the
  // socket bot) post over Slack's Web API with the same bot token.
  const botToken = process.env.SLACK_BOT_TOKEN && process.env.SLACK_BOT_TOKEN !== 'FILL_KARO' ? process.env.SLACK_BOT_TOKEN : '';
  const client  = req.app.locals.slackClient || (botToken && {
    chat: { postMessage: async (msg) => {
      const r = await fetch('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${botToken}`, 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(msg),
      });
      const d = await r.json().catch(() => ({}));
      if (!d.ok) { const e = new Error(d.error || ('http ' + r.status)); e.data = d; throw e; }
      return d;
    } },
  });
  // first of these that looks like a real Slack user id (U…/W…)
  const adminId = [process.env.ADMIN_EMAIL_SLACK_ID, process.env.ADMIN_SLACK_USER_ID, process.env.SAJAN_SLACK_ID]
    .map(s => String(s || '').trim()).find(s => /^[UW][A-Z0-9]{6,}$/.test(s));
  if (!client) return res.status(503).json({ error: 'SLACK_BOT_TOKEN not configured' });
  if (!adminId) return res.status(503).json({ error: 'Admin Slack user id not configured' });

  const now = Date.now();
  while (sent.length && sent[0] < now - 3600_000) sent.shift();
  if (sent.length >= 40) return res.status(429).json({ error: 'Too many alerts this hour' });

  const title = clean(req.body?.title, 120) || 'OM';
  const lines = (Array.isArray(req.body?.lines) ? req.body.lines : []).map(l => clean(l, 300)).filter(Boolean).slice(0, 12);
  if (!lines.length) return res.status(400).json({ error: 'lines[] required' });

  try {
    await client.chat.postMessage({
      channel: adminId,
      text   : `🕉️ ${title}: ${lines[0]}`,                         // this line is the iPhone banner
      blocks : [
        { type: 'section', text: { type: 'mrkdwn', text: `*🕉️ ${title}*\n` + lines.map(l => '• ' + l).join('\n') } },
        { type: 'context', elements: [{ type: 'mrkdwn', text: 'OM phone agent' }] },
      ],
      unfurl_links: false,
    });
    sent.push(now);
    res.json({ success: true });
  } catch (err) {
    res.status(502).json({ error: 'Slack: ' + (err.data?.error || err.message) });
  }
});

module.exports = router;
