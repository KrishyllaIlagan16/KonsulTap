/* Admin management of doctors and their schedules. Every route is admin-only and every change is written to the audit log.
   Doctors are never deleted (their history must stay): they are deactivated instead. */
const router = require('express').Router();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { q, tx } = require('../config/db');
const { tz, appUrl, inviteTokenHours } = require('../config/env');
const { requireRole } = require('../middleware/auth');
const { wrap, HttpError, clean, EMAIL_RE } = require('../utils/http');
const { works, nowIn } = require('../utils/logic');
const { parseSchedule } = require('../utils/schedule');
const { reassignAppts } = require('../utils/slots');
const { createToken } = require('../utils/resetTokens');
const { checkPassword } = require('../utils/password');
const { doctorInviteEmail, doctorCredentialsEmail } = require('../utils/emailTemplates');
const { sendMail } = require('../utils/mailer');
const { audit } = require('../utils/audit');

const TEMP_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
const makeTempPassword = () => 'KT-' + Array.from({ length: 8 }, () => TEMP_CHARS[crypto.randomInt(TEMP_CHARS.length)]).join('');

const admin = requireRole('admin');
const docRow = async id => (await q('SELECT * FROM doctors WHERE id = ?', [id]))[0];
const shape = d => ({ ...d, days: String(d.days).split(',').map(Number) });

/** Pending/confirmed appointments of a doctor that have not happened yet (this hour onwards). */
async function upcoming(docId) {
  const now = nowIn(tz);
  return q(`SELECT * FROM appointments WHERE status IN ('pending','confirmed') AND COALESCE(doctor_id, pref_doctor_id) = ?
    AND (appt_date > ? OR (appt_date = ? AND appt_time >= ?)) ORDER BY appt_date, appt_time`, [docId, now.date, now.date, String(now.hour).padStart(2, '0') + ':00']);
}

/** Emails a one-time "create your password" link to the doctor's account email. */
async function sendInvite(docId, req) {
  let [u] = await q("SELECT id, name, username, email FROM users WHERE role = 'doctor' AND ref_id = ?", [docId]);
  if (!u) {
    const doc = await docRow(docId);
    if (!doc) throw new HttpError(404, 'Doctor not found.');
    const username = 'd' + String(doc.id).padStart(3, '0');
    await q("INSERT INTO users (role, username, name, ref_id) VALUES ('doctor',?,?,?)", [username, doc.name, doc.id]);
    [u] = await q("SELECT id, name, username, email FROM users WHERE role = 'doctor' AND ref_id = ?", [docId]);
  }
  if (!u.email || !EMAIL_RE.test(u.email)) throw new HttpError(400, 'Add an email address for this doctor first.');
  const token = await createToken(u.id, inviteTokenHours * 60, req.ip);
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  const baseUrl = process.env.VERCEL && /^https?:\/\/(localhost|127\.0\.0\.1)\b/i.test(appUrl) && host ? `https://${host}` : appUrl;
  const m = doctorInviteEmail({ name: u.name, doctorId: u.username.toUpperCase(), link: `${baseUrl}/#/reset/${token}`, hours: inviteTokenHours });
  const r = await sendMail({ to: u.email, subject: m.subject, body: m.text, html: m.html, kind: 'invite', sensitive: true });
  await audit(req, 'doctor_invite', 'doctor', docId, u.email);
  return { ok: r.ok, note: r.note };
}

// ---- list (with account state and how many upcoming appointments each doctor has) ----
router.get('/admin/doctors', admin, wrap(async (req, res) => {
  const where = ['1 = 1'], params = [nowIn(tz).date];
  if (Number(req.query.dept)) { where.push('d.dept_id = ?'); params.push(Number(req.query.dept)); }
  if (req.query.status === 'active') where.push('d.on_duty = 1'); else if (req.query.status === 'inactive') where.push('d.on_duty = 0');
  if (req.query.q) { const like = '%' + String(req.query.q).replace(/[\\%_]/g, '\\$&').slice(0, 60) + '%'; where.push('(d.name LIKE ? OR u.username LIKE ?)'); params.push(like, like); }
  const rows = await q(`SELECT d.id, d.name, d.dept_id, p.name AS dept, d.room, d.days, d.shift, d.start_hour, d.end_hour, d.on_duty,
      u.username, u.email, u.last_login, (u.password_hash IS NOT NULL) AS has_password,
      (SELECT COUNT(*) FROM appointments a WHERE a.status IN ('pending','confirmed') AND a.appt_date >= ? AND COALESCE(a.doctor_id, a.pref_doctor_id) = d.id) AS upcoming
    FROM doctors d JOIN departments p ON p.id = d.dept_id LEFT JOIN users u ON u.role = 'doctor' AND u.ref_id = d.id
    WHERE ${where.join(' AND ')} ORDER BY p.name, d.name LIMIT 300`, params);
  res.json(rows.map(r => ({ ...shape(r), doctor_code: r.username ? r.username.toUpperCase() : null })));
}));

// ---- add a doctor: requires email, creates login with a temporary password (auto-generated if blank), and emails Doctor ID + temporary password ----
router.post('/admin/doctors', admin, wrap(async (req, res) => {
  const b = req.body || {};
  const name = clean(b.name, 120), room = clean(b.room, 30), email = clean(b.email, 190).toLowerCase(), deptId = Number(b.dept_id);
  const typedPw = typeof b.password === 'string' ? b.password : '';
  if (name.length < 2 || !room || !deptId) throw new HttpError(400, 'Enter the name, department and room.');
  if (!email || !EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email address so we can send the doctor their ID and temporary password.');
  const [dupEmail] = await q('SELECT id FROM users WHERE LOWER(email) = ? AND active = 1 LIMIT 1', [email]);
  if (dupEmail) throw new HttpError(409, 'This email is already registered.');

  let tempPassword = typedPw;
  if (tempPassword) {
    if (typeof b.confirm === 'string' && b.confirm !== tempPassword) throw new HttpError(400, 'The passwords do not match.');
    const pwProblem = checkPassword(tempPassword, { email, name });
    if (pwProblem) throw new HttpError(400, pwProblem);
  } else {
    tempPassword = makeTempPassword();
  }

  const sched = parseSchedule(b);
  if (!(await q('SELECT id FROM departments WHERE id = ?', [deptId])).length) throw new HttpError(400, 'Choose a department.');
  const hash = await bcrypt.hash(tempPassword, 10);
  let created = null;
  for (let i = 0; i < 5 && !created; i++) {                      // new id = highest + 1; retry if two admins add at the same moment
    try {
      created = await tx(async c => {
        const [[mx]] = await c.query('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM doctors');
        await c.query('INSERT INTO doctors (id, name, dept_id, room, days, shift, start_hour, end_hour, on_duty) VALUES (?,?,?,?,?,?,?,?,1)', [mx.n, name, deptId, room, sched.days, sched.shift, sched.start_hour, sched.end_hour]);
        const username = 'd' + String(mx.n).padStart(3, '0');
        await c.query("INSERT INTO users (role, username, name, email, password_hash, ref_id) VALUES ('doctor',?,?,?,?,?)", [username, name, email, hash, mx.n]);
        return { id: mx.n, username };
      });
    } catch (e) { if (e.code !== 'ER_DUP_ENTRY') throw e; }
  }
  if (!created) throw new HttpError(500, 'Could not add the doctor. Please try again.');

  const doctorCode = created.username.toUpperCase();
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  const baseUrl = process.env.VERCEL && /^https?:\/\/(localhost|127\.0\.0\.1)\b/i.test(appUrl) && host ? `https://${host}` : appUrl;
  const mail = doctorCredentialsEmail({ name, doctorId: doctorCode, tempPassword, loginUrl: `${baseUrl}/#/portal/staff-login`, forgotUrl: `${baseUrl}/#/forgot/doctor` });
  // Run audit log + email send in parallel to minimize response wait time
  const [, sent] = await Promise.all([
    audit(req, 'doctor_create', 'doctor', created.id, name),
    sendMail({ to: email, subject: mail.subject, body: mail.text, html: mail.html, kind: 'invite', sensitive: true })
  ]);
  res.status(201).json({ id: created.id, doctor_code: doctorCode, has_password: true, emailed: sent.ok, email_note: sent.note });
}));

// ---- edit details and schedule. If the new schedule leaves booked patients without a doctor, the admin must confirm first. ----
router.put('/admin/doctors/:id', admin, wrap(async (req, res) => {
  const id = Number(req.params.id), b = req.body || {}, doc = await docRow(id);
  if (!doc) throw new HttpError(404, 'Doctor not found.');
  const name = b.name !== undefined ? clean(b.name, 120) : doc.name, room = b.room !== undefined ? clean(b.room, 30) : doc.room;
  const deptId = b.dept_id !== undefined ? Number(b.dept_id) : doc.dept_id;
  const email = b.email !== undefined ? clean(b.email, 190).toLowerCase() : undefined;
  if (name.length < 2 || !room) throw new HttpError(400, 'Enter the name and room.');
  if (email && !EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email address.');
  const sched = parseSchedule(b, doc);
  const booked = await upcoming(id);
  if (deptId !== doc.dept_id) {
    if (!(await q('SELECT id FROM departments WHERE id = ?', [deptId])).length) throw new HttpError(400, 'Choose a department.');
    if (booked.length) throw new HttpError(409, `This doctor has ${booked.length} upcoming appointment(s). Move or cancel them before changing the department.`);
  }
  const updated = { ...doc, ...sched, name, room, dept_id: deptId };
  const conflicts = booked.filter(a => !works(updated, a.appt_date, +a.appt_time.slice(0, 2)));
  if (conflicts.length && !b.confirm) {
    const e = new HttpError(409, `${conflicts.length} upcoming appointment(s) fall outside the new schedule. They will be moved to another doctor or the patients will be asked to reschedule.`);
    e.extra = { requires_confirm: true, conflicts: conflicts.length }; throw e;
  }
  await tx(async c => {
    await c.query('UPDATE doctors SET name = ?, dept_id = ?, room = ?, days = ?, shift = ?, start_hour = ?, end_hour = ? WHERE id = ?', [name, deptId, room, sched.days, sched.shift, sched.start_hour, sched.end_hour, id]);
    await c.query("UPDATE users SET name = ?, email = COALESCE(?, email) WHERE role = 'doctor' AND ref_id = ?", [name, email === undefined ? null : (email || null), id]);
    if (email === '') await c.query("UPDATE users SET email = NULL WHERE role = 'doctor' AND ref_id = ?", [id]);
  });
  const reassigned = conflicts.length ? await reassignAppts(updated, conflicts, 'schedule') : null;
  await audit(req, 'doctor_update', 'doctor', id, name);
  res.json({ ok: true, reassigned });
}));

// ---- deactivate (removes doctor from KonsulTap & frees their email for reuse) / reactivate ----
router.post('/admin/doctors/:id/active', admin, wrap(async (req, res) => {
  const id = Number(req.params.id), active = (req.body || {}).active !== false && (req.body || {}).active !== 0, doc = await docRow(id);
  if (!doc) throw new HttpError(404, 'Doctor not found.');
  const booked = active ? [] : await upcoming(id);
  if (booked.length && !(req.body || {}).confirm) {
    const e = new HttpError(409, `This doctor has ${booked.length} upcoming appointment(s). They will be moved to another doctor or the patients will be asked to reschedule.`);
    e.extra = { requires_confirm: true, conflicts: booked.length }; throw e;
  }
  if (!active) {
    // Reassign any upcoming patients first while the doctor record still exists for email details
    const reassigned = booked.length ? await reassignAppts({ ...doc, on_duty: 0 }, booked, 'inactive') : null;
    await tx(async c => {
      const [urows] = await c.query("SELECT id FROM users WHERE role = 'doctor' AND ref_id = ?", [id]);
      if (urows.length) await c.query('DELETE FROM password_resets WHERE user_id IN (?)', [urows.map(u => u.id)]);
      await c.query('DELETE FROM doctor_leave WHERE doctor_id = ?', [id]);
      await c.query("DELETE FROM users WHERE role = 'doctor' AND ref_id = ?", [id]);
      await c.query('DELETE FROM doctors WHERE id = ?', [id]);
    });
    await audit(req, 'doctor_deactivate', 'doctor', id, doc.name);
    return res.json({ ok: true, active: false, removed: true, reassigned });
  }
  await tx(async c => {
    await c.query('UPDATE doctors SET on_duty = 1 WHERE id = ?', [id]);
    await c.query("UPDATE users SET active = 1 WHERE role = 'doctor' AND ref_id = ?", [id]);
  });
  await audit(req, 'doctor_activate', 'doctor', id, doc.name);
  res.json({ ok: true, active: true, reassigned: null });
}));

// ---- (re)send the "create your password" link ----
router.post('/admin/doctors/:id/invite', admin, wrap(async (req, res) => {
  if (!(await docRow(Number(req.params.id)))) throw new HttpError(404, 'Doctor not found.');
  res.json(await sendInvite(Number(req.params.id), req));
}));

// ---- admin accounts: list and create additional administrator accounts ----
router.get('/admin/admins', admin, wrap(async (req, res) => {
  res.json(await q("SELECT id, username, name, email, active, last_login, created_at FROM users WHERE role = 'admin' ORDER BY id"));
}));

router.post('/admin/admins', admin, wrap(async (req, res) => {
  const b = req.body || {};
  const name = clean(b.name, 120), username = clean(b.username, 40).toLowerCase(), email = clean(b.email, 190).toLowerCase();
  const password = typeof b.password === 'string' ? b.password : '';
  if (name.length < 2 || !/^[a-z0-9._-]{3,40}$/.test(username)) throw new HttpError(400, 'Enter a full name and a username (3–40 letters, numbers, dots, hyphens or underscores).');
  if (email && !EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email address.');
  if (!password) throw new HttpError(400, 'Enter a password (at least 8 characters).');
  if (typeof b.confirm === 'string' && b.confirm !== password) throw new HttpError(400, 'The passwords do not match.');
  const pwProblem = checkPassword(password, { username, email, name });
  if (pwProblem) throw new HttpError(400, pwProblem);

  const [dupUser] = await q('SELECT id FROM users WHERE LOWER(username) = ? LIMIT 1', [username]);
  if (dupUser) throw new HttpError(409, 'That username is already taken.');
  if (email) {
    const [dupEmail] = await q('SELECT id FROM users WHERE LOWER(email) = ? AND active = 1 LIMIT 1', [email]);
    if (dupEmail) throw new HttpError(409, 'This email is already registered.');
  }
  const hash = await bcrypt.hash(password, 10);
  const r = await q("INSERT INTO users (role, username, name, email, password_hash) VALUES ('admin',?,?,?,?)", [username, name, email || null, hash]);
  await audit(req, 'admin_create', 'user', r.insertId, username);
  res.status(201).json({ id: r.insertId, username, name, email: email || null });
}));

module.exports = router;
