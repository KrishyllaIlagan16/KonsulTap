const nodemailer = require('nodemailer');
const { mail } = require('../config/env');
const { pool } = require('../config/db');

// Direct SSL on port 465 skips STARTTLS negotiation and is noticeably faster on serverless (Vercel)
const transport = mail.user && mail.pass
  ? nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: mail.user, pass: mail.pass }, connectionTimeout: 6000, greetingTimeout: 6000, socketTimeout: 12000 })
  : null;

/** Sends one email via SMTP without extra DB round-trips. Never throws. */
async function smtpSend(m) {
  if (!transport) return { ok: false, note: 'Email is not set up yet: add MAIL_USER and MAIL_APP_PASSWORD to .env. It will be sent automatically once set up.' };
  try {
    await transport.sendMail({ from: `"KonsulTap" <${mail.user}>`, to: m.to, subject: m.subject, text: m.body, html: m.html || undefined });
    return { ok: true, note: 'Sent from ' + mail.user };
  } catch (e) {
    return { ok: false, note: 'Email failed: ' + e.message };
  }
}

/** Tries to deliver one already-stored outbox email and records the result. Never throws. */
async function deliver(id, m) {
  const { ok, note } = await smtpSend(m);
  try { await pool.query('UPDATE emails SET delivered = ?, note = ?, attempts = attempts + ?, last_attempt_at = NOW() WHERE id = ?', [ok ? 1 : 0, note.slice(0, 250), transport ? 1 : 0, id]); } catch {}
  return { ok, note, id };
}

/** Sends immediately via SMTP and records the result in a single outbox INSERT (faster than INSERT + UPDATE). */
async function sendMail({ to, subject, body, html = null, kind = 'general', appointmentId = null, sensitive = false }) {
  const { ok, note } = await smtpSend({ to, subject, body, html });
  let id = null;
  try {
    id = (await pool.query(
      'INSERT INTO emails (to_addr, subject, body, html, kind, appointment_id, delivered, attempts, note, last_attempt_at) VALUES (?,?,?,?,?,?,?,?,?,NOW())',
      [to, subject, sensitive ? '[Content hidden for security: contains a private link]' : body, sensitive ? null : html, kind, appointmentId, ok ? 1 : 0, sensitive ? 5 : (transport ? 1 : 0), note.slice(0, 250)]
    ))[0].insertId;
  } catch { /* outbox write failed: email result still returned */ }
  return { ok, note, id };
}

/** Called by a background job: re-sends emails that failed (or were queued before email was set up). */
async function retryFailed() {
  if (!transport) return 0;
  const [rows] = await pool.query(`SELECT id, to_addr, subject, body, html FROM emails
    WHERE delivered = 0 AND attempts < 5 AND sent_at > DATE_SUB(NOW(), INTERVAL 24 HOUR)
      AND (last_attempt_at IS NULL OR last_attempt_at < DATE_SUB(NOW(), INTERVAL 2 MINUTE)) ORDER BY id LIMIT 20`);
  for (const r of rows) await deliver(r.id, { to: r.to_addr, subject: r.subject, body: r.body, html: r.html });
  return rows.length;
}

/** Admin "Resend" button: sends a stored email again. */
async function resendEmail(id) {
  const [[r]] = await pool.query('SELECT id, to_addr, subject, body, html, kind FROM emails WHERE id = ?', [id]);
  if (r && ['password_reset', 'invite'].includes(r.kind)) return { ok: false, note: 'Emails with private links cannot be resent. Send a new link instead.', id };
  return r ? deliver(r.id, { to: r.to_addr, subject: r.subject, body: r.body, html: r.html }) : null;
}

const isConfigured = () => !!transport;
module.exports = { sendMail, retryFailed, resendEmail, isConfigured, transport };
