'use strict';
/* Snackible HR backend. Zero dependencies: Node 22.5+ (built-in node:sqlite, node:http, node:crypto).
   Run:  node server.js        (HR_PASSWORD, PORT, DB_PATH, HOST are optional env vars) */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const gcal = require('./gcal');

const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'hr.db');
const HR_PASSWORD = process.env.HR_PASSWORD || 'HR@snackible';
const SESSION_MS = 8 * 3600 * 1000;
const COOKIE = 'snk_admin';
/* Leave rules (from HR, 14 Dec 2026). Leave accrues on the 1st of each month of the calendar year, no carry-over.
   WFH_PER_MONTH is provisional: to be confirmed with Aditya. */
const PROBATION_MONTHS = 6;
const LEAVE_RATE = { probation: 1, fulltime: 2.5 }; // leaves earned per month
const WFH_PER_MONTH = 1;
const BACKDATE_DAYS = 7; // leave (e.g. sick) can be logged up to this many days after the fact
const TYPES = ['leave', 'wfh', 'comp'];
const REGISTER = (() => { try { return require('./register'); } catch { return require('./register.example'); } })(); // real register.js is private and not in git
const HOLIDAYS = { '2026-12-25': 'Christmas Day', '2027-01-01': "New Year's Day", '2027-01-26': 'Republic Day' };

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
/* one-time move from the old fixed-quota schema (annual/sick/casual): keep a backup, then rebuild */
if (db.prepare('PRAGMA table_info(employees)').all().some(c => c.name === 'annual_t')) {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  fs.copyFileSync(DB_PATH, DB_PATH + '.before-register.bak');
  db.exec('DROP TABLE IF EXISTS attendance; DROP TABLE IF EXISTS requests; DROP TABLE IF EXISTS employees;');
}
db.exec(`
CREATE TABLE IF NOT EXISTS employees (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', dept TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
  bio_no INTEGER, dob TEXT NOT NULL DEFAULT '', joined TEXT NOT NULL DEFAULT '', comp REAL NOT NULL DEFAULT 0, pos INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT, emp TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  type TEXT NOT NULL, from_d TEXT NOT NULL, to_d TEXT NOT NULL, days REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', reason TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', decided INTEGER);
CREATE TABLE IF NOT EXISTS attendance (
  emp TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE, date TEXT NOT NULL, t_in TEXT NOT NULL, t_out TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (emp, date));
CREATE TABLE IF NOT EXISTS uploads (id INTEGER PRIMARY KEY AUTOINCREMENT, ym TEXT NOT NULL, people INTEGER NOT NULL, rows INTEGER NOT NULL, file TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`);

if (!db.prepare('PRAGMA table_info(requests)').all().some(c => c.name === 'on_calendar')) db.exec('ALTER TABLE requests ADD COLUMN on_calendar INTEGER NOT NULL DEFAULT 0');

/* Readable register for anyone opening hr.db directly: DOB, date of joining, total time in the company, probation status. Always up to date. */
db.exec(`DROP VIEW IF EXISTS employee_register;
CREATE VIEW employee_register AS
SELECT "Id","Biometric No","Employee Name","Designation","Date of Birth","Date of Joining","Total Months in Company",
  ("Total Months in Company" / 12) || ' yr ' || ("Total Months in Company" % 12) || ' mo' AS "Total Time in Company", "Status"
FROM (
  SELECT id AS "Id", bio_no AS "Biometric No", name AS "Employee Name", title AS "Designation", dob AS "Date of Birth", joined AS "Date of Joining",
    (CAST(strftime('%Y','now','localtime') AS INTEGER) - CAST(strftime('%Y', joined) AS INTEGER)) * 12
      + CAST(strftime('%m','now','localtime') AS INTEGER) - CAST(strftime('%m', joined) AS INTEGER)
      - (strftime('%d','now','localtime') < strftime('%d', joined)) AS "Total Months in Company",
    CASE WHEN date(joined, '+${PROBATION_MONTHS} months') <= date('now','localtime') THEN 'Full Time' ELSE 'Probation' END AS "Status", pos
  FROM employees WHERE joined != '' ORDER BY pos);`);

/* ---------- helpers ---------- */
const pad = n => String(n).padStart(2, '0');
const isoOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseD = s => new Date(s + 'T00:00:00');
const isWeekend = d => d.getDay() % 6 === 0;
const todayS = () => isoOf(new Date());
const shortDate = () => new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/, TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const validDate = s => typeof s === 'string' && DATE_RE.test(s) && isoOf(parseD(s)) === s;
const tx = fn => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
const logIt = text => db.prepare('INSERT INTO log (text, at) VALUES (?, ?)').run(text, shortDate());
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg, status = 400) => { throw new HttpError(status, msg); };
const clean = (v, max) => String(v ?? '').trim().slice(0, max);

function workingDays(from, to) {
  let n = 0;
  for (const d = parseD(from), end = parseD(to); d <= end; d.setDate(d.getDate() + 1)) if (!isWeekend(d) && !HOLIDAYS[isoOf(d)]) n++;
  return n;
}
const firstName = e => e.name.split(' ')[0];

/* ---------- leave rules ---------- */
function addMonths(s, n) {
  const d = parseD(s), day = d.getDate(); d.setDate(1); d.setMonth(d.getMonth() + n);
  d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); return isoOf(d);
}
const statusOn = (e, dateS) => (!e.joined || dateS >= addMonths(e.joined, PROBATION_MONTHS) ? 'fulltime' : 'probation');
/* leaves earned so far this calendar year: credited on the 1st of each month; in the joining month only if joined on or before the 15th */
function accrued(e, today = todayS()) {
  const year = today.slice(0, 4), upTo = +today.slice(5, 7); let total = 0;
  for (let m = 1; m <= upTo; m++) {
    const ym = `${year}-${pad(m)}`; let when = ym + '-01';
    if (e.joined) {
      if (e.joined.slice(0, 7) > ym) continue;
      if (e.joined.slice(0, 7) === ym) { if (+e.joined.slice(8) > 15) continue; when = e.joined; }
    }
    total += LEAVE_RATE[statusOn(e, when)];
  }
  return total;
}
const leaveUsed = (empId, year) => db.prepare(`SELECT COALESCE(SUM(days),0) AS n FROM requests WHERE emp=? AND type='leave' AND status='approved' AND from_d LIKE ?`).get(empId, year + '-%').n;
const lastOfMonth = ym => isoOf(new Date(+ym.slice(0, 4), +ym.slice(5, 7), 0));
const monthsBetween = (from, to) => { const out = []; for (let d = new Date(+from.slice(0, 4), +from.slice(5, 7) - 1, 1); isoOf(d).slice(0, 7) <= to.slice(0, 7); d.setMonth(d.getMonth() + 1)) out.push(isoOf(d).slice(0, 7)); return out; };
const daysIn = (from, to, ym) => { const a = from > ym + '-01' ? from : ym + '-01', b = to < lastOfMonth(ym) ? to : lastOfMonth(ym); return a <= b ? workingDays(a, b) : 0; };
function wfhUsed(empId, ym, statuses, exceptId = 0) {
  return db.prepare(`SELECT from_d, to_d FROM requests WHERE emp=? AND type='wfh' AND id != ? AND status IN (${statuses.map(() => '?').join(',')}) AND from_d <= ? AND to_d >= ?`)
    .all(empId, exceptId, ...statuses, lastOfMonth(ym), ym + '-01').reduce((n, r) => n + daysIn(r.from_d, r.to_d, ym), 0);
}
/* why this request can't be granted, or '' if it can */
function shortfall(e, r, statuses, exceptId = 0) {
  if (r.type === 'comp') return e.comp < r.days ? `only ${e.comp} comp off${e.comp === 1 ? '' : 's'} available` : '';
  if (r.type === 'leave') { const have = accrued(e) - leaveUsed(e.id, todayS().slice(0, 4)); return r.days > have ? `only ${have} leave${have === 1 ? '' : 's'} earned so far` : ''; }
  for (const ym of monthsBetween(r.from, r.to)) {
    const want = daysIn(r.from, r.to, ym), used = wfhUsed(e.id, ym, statuses, exceptId);
    if (want + used > WFH_PER_MONTH) { const mo = new Date(ym + "-01T00:00:00").toLocaleDateString("en-GB", { month: "long" }); return used ? `you already have WFH in ${mo} (the limit is ${WFH_PER_MONTH} a month)` : `WFH is ${WFH_PER_MONTH} day a month, so ${mo} cannot take ${want}`; }
  }
  return '';
}
const dateParts = (a, b) => { /* whole years, months, days from a to b (ISO strings) */
  let y = +b.slice(0, 4) - +a.slice(0, 4), m = +b.slice(5, 7) - +a.slice(5, 7), d = +b.slice(8) - +a.slice(8);
  if (d < 0) { m--; d += new Date(+b.slice(0, 4), +b.slice(5, 7) - 1, 0).getDate(); } if (m < 0) { y--; m += 12; } return { y, m, d };
};
function tenure(joined, today) {
  if (!joined || joined > today) return { text: '', months: 0 };
  const { y, m, d } = dateParts(joined, today), parts = [];
  if (y) parts.push(`${y} yr`); if (m) parts.push(`${m} mo`); if (!y && !m) parts.push(`${d} day${d === 1 ? '' : 's'}`);
  return { text: parts.join(' '), months: y * 12 + m };
}
const TEAMS = [[/director/i, 'Leadership'], [/hr & admin/i, 'HR & Admin'], [/purchase/i, 'Purchase'], [/business development/i, 'Business Development'], [/warehouse|operations|qc\/qa/i, 'Operations'],
  [/e-?commerce/i, 'E-commerce'], [/r&d/i, 'R&D'], [/marketing/i, 'Marketing'], [/video|graphic/i, 'Creative'], [/customer/i, 'Customer Relations'], [/founders/i, 'Founders Office'], [/finance/i, 'Finance']];
const teamOf = title => (TEAMS.find(([re]) => re.test(title)) || [0, ''])[1];

const getSetting = k => db.prepare('SELECT v FROM settings WHERE k = ?').get(k)?.v;
const setSetting = (k, v) => db.prepare('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);

function insertEmployee(e, pos) {
  db.prepare('INSERT INTO employees (id,name,title,dept,email,bio_no,dob,joined,comp,pos) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(e.id, e.name, e.title || '', e.dept ?? teamOf(e.title || ''), e.email || '', e.bio ?? null, e.dob || '', e.joined || '', e.comp || 0, pos);
}

/* ---------- the team: loaded from the Employee Register (register.js) on first run, or "Reset team" ---------- */
function seed() {
  tx(() => {
    for (const t of ['attendance', 'requests', 'uploads', 'log', 'employees']) db.exec(`DELETE FROM ${t}`);
    db.exec(`DELETE FROM sqlite_sequence WHERE name IN ('requests','uploads','log')`);
    REGISTER.forEach((p, i) => insertEmployee(p, i));
    setSetting('lateAfter', '09:15');
  });
}
if (!db.prepare('SELECT COUNT(*) AS n FROM employees').get().n) seed();
if (!getSetting('lateAfter')) setSetting('lateAfter', '09:15');

/* ---------- read model ---------- */
function state() {
  const today = todayS(), year = today.slice(0, 4), ym = today.slice(0, 7);
  const employees = db.prepare('SELECT * FROM employees ORDER BY pos, id').all().map(e => {
    const status = statusOn(e, today), t = tenure(e.joined, today);
    return { id: e.id, name: e.name, title: e.title, dept: e.dept, email: e.email, bio: e.bio_no, dob: e.dob, joined: e.joined,
      tenure: t.text, tenureMonths: t.months, status, probationEnds: e.joined ? addMonths(e.joined, PROBATION_MONTHS) : '', rate: LEAVE_RATE[status],
      leave: { t: accrued(e, today), u: leaveUsed(e.id, year) }, wfh: { t: WFH_PER_MONTH, u: wfhUsed(e.id, ym, ['approved']) }, comp: e.comp };
  });
  const requests = db.prepare('SELECT * FROM requests ORDER BY id').all().map(r => {
    const o = { id: r.id, emp: r.emp, type: r.type, from: r.from_d, to: r.to_d, days: r.days, status: r.status, reason: r.reason };
    if (r.note) o.note = r.note; if (r.decided) o.decided = r.decided; if (r.on_calendar) o.onCalendar = true; return o; });
  const attendance = {};
  for (const a of db.prepare('SELECT * FROM attendance ORDER BY date').all()) ((attendance[a.date.slice(0, 7)] ||= {})[a.emp] ||= {})[a.date] = { in: a.t_in, out: a.t_out };
  return {
    employees, requests, attendance,
    uploads: db.prepare('SELECT ym,people,rows,file,at FROM uploads ORDER BY id').all(),
    log: db.prepare('SELECT text,at FROM log ORDER BY id DESC LIMIT 30').all(),
    settings: { lateAfter: getSetting('lateAfter') }, holidays: HOLIDAYS, today,
    rules: { probationMonths: PROBATION_MONTHS, leaveRate: LEAVE_RATE, wfhPerMonth: WFH_PER_MONTH },
    calendar: { connected: gcal.configured() },
  };
}

/* ---------- admin auth ---------- */
const salt = crypto.randomBytes(16);
const pwKey = crypto.scryptSync(HR_PASSWORD, salt, 32);
const sessions = new Map(); // token -> expiry ms
const fails = new Map(); // ip -> {n, until}
const passwordOk = pw => crypto.timingSafeEqual(crypto.scryptSync(String(pw ?? ''), salt, 32), pwKey);
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]).map(([k, ...v]) => [k, v.join('=')]));
function isAdmin(req) {
  const t = cookies(req)[COOKIE], exp = t && sessions.get(t);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(t); return false; }
  return true;
}
const needAdmin = req => { if (!isAdmin(req)) bad('HR desk is locked. Sign in with the HR password.', 401); };
setInterval(() => { const n = Date.now(); for (const [t, e] of sessions) if (e < n) sessions.delete(t); }, 600000).unref();

/* ---------- handlers ---------- */
const routes = [];
const route = (method, pattern, fn, { admin = false } = {}) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn, admin });

route('GET', '/api/state', () => state());
route('GET', '/api/admin/session', (req) => ({ admin: isAdmin(req) }));

route('POST', '/api/admin/login', (req, body, res) => {
  const ip = req.socket.remoteAddress || '?', f = fails.get(ip);
  if (f && f.until > Date.now()) bad(`Too many tries. Wait ${Math.ceil((f.until - Date.now()) / 1000)} seconds and try again.`, 429);
  if (!passwordOk(body.password)) {
    const n = (f?.n || 0) + 1; fails.set(ip, { n, until: n >= 5 ? Date.now() + 60000 : 0 });
    bad("That password didn't match. Check it and try again.", 401);
  }
  fails.delete(ip);
  const token = crypto.randomBytes(32).toString('hex'); sessions.set(token, Date.now() + SESSION_MS);
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`);
  return { admin: true };
});
route('POST', '/api/admin/logout', (req, body, res) => {
  const t = cookies(req)[COOKIE]; if (t) sessions.delete(t);
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  return { admin: false };
});

/* employee: create a request */
route('POST', '/api/requests', (req, b) => {
  const e = db.prepare('SELECT * FROM employees WHERE id = ?').get(clean(b.emp, 60)); if (!e) bad('We could not find that person.', 404);
  const type = b.type, from = b.from, to = b.to;
  if (!TYPES.includes(type)) bad('Pick a kind of time off.');
  if (!validDate(from) || !validDate(to)) bad('Pick valid dates.');
  if (to < from) bad('Your end date is before your start date.');
  const earliest = type === 'leave' ? isoOf(new Date(Date.now() - BACKDATE_DAYS * 864e5)) : todayS();
  if (from < earliest) bad(type === 'leave' ? `Leave can be logged up to ${BACKDATE_DAYS} days after the fact. Those dates are earlier than that.` : 'Those dates are in the past. Pick today or later.');
  const days = workingDays(from, to);
  if (days === 0) bad('Those dates are all weekend or holiday, so nothing would be used.');
  const clash = db.prepare(`SELECT type, from_d, to_d FROM requests WHERE emp=? AND status!='rejected' AND from_d<=? AND ?<=to_d`).get(e.id, to, from);
  if (clash) bad(`You already have ${clash.type} leave on ${clash.from_d}${clash.to_d !== clash.from_d ? ' to ' + clash.to_d : ''}.`, 409);
  const why = shortfall(e, { type, from, to, days }, ['approved', 'pending']);
  if (why) bad(`That's ${days} working day${days > 1 ? 's' : ''}, but ${why}.`, 409);
  const id = db.prepare('INSERT INTO requests (emp,type,from_d,to_d,days,reason) VALUES (?,?,?,?,?,?)').run(e.id, type, from, to, days, clean(b.reason, 500)).lastInsertRowid;
  return { id: Number(id), days };
});

/* employee: cancel their own pending request */
route('DELETE', '/api/requests/:id', (req, b, res, p) => {
  const r = db.prepare('SELECT status FROM requests WHERE id = ?').get(+p.id); if (!r) bad('That request is already gone.', 404);
  if (r.status !== 'pending') bad('HR has already answered this one, so it can no longer be cancelled.', 409);
  db.prepare('DELETE FROM requests WHERE id = ?').run(+p.id); return { ok: true };
});

/* shared Google Calendar: approved leave that isn't on it yet. A Google failure never undoes an approval. */
async function syncCalendar(onlyId) {
  const rows = db.prepare(`SELECT r.id, r.emp, e.name, r.type, r.from_d, r.to_d FROM requests r JOIN employees e ON e.id = r.emp
    WHERE r.status='approved' AND r.on_calendar=0 AND r.to_d >= ? ${onlyId ? 'AND r.id = ?' : ''} ORDER BY r.from_d`).all(...(onlyId ? [todayS(), onlyId] : [todayS()]));
  let added = 0;
  for (const r of rows) {
    try { await gcal.addLeave({ id: r.id, emp: r.emp, name: r.name, type: r.type, from: r.from_d, to: r.to_d }); }
    catch (e) { console.error('Calendar sync:', e.message); return { added, failed: rows.length - added, error: e.message }; }
    db.prepare('UPDATE requests SET on_calendar=1 WHERE id=?').run(r.id); added++;
  }
  return { added, failed: 0 };
}
route('POST', '/api/calendar/sync', () => { if (!gcal.configured()) bad(gcal.problem(), 409); return syncCalendar(); }, { admin: true });

/* admin: decide */
const approve = (req, b, res, p) => tx(() => {
  const r = db.prepare('SELECT * FROM requests WHERE id = ?').get(+p.id); if (!r) bad('That request no longer exists.', 404);
  if (r.status !== 'pending') bad('This request was already answered.', 409);
  const e = db.prepare('SELECT * FROM employees WHERE id = ?').get(r.emp);
  const why = shortfall(e, { type: r.type, from: r.from_d, to: r.to_d, days: r.days }, ['approved'], r.id);
  if (why) bad(`${firstName(e)} can't take this: ${why}. Decline it, or ask for fewer days.`, 409);
  if (r.type === 'comp') db.prepare('UPDATE employees SET comp = comp - ? WHERE id = ?').run(r.days, e.id);
  db.prepare(`UPDATE requests SET status='approved', decided=? WHERE id=?`).run(Date.now(), r.id);
  logIt(`Approved ${r.type} leave for ${firstName(e)}`); return { ok: true };
});
route('POST', '/api/requests/:id/approve', async (req, b, res, p) => {
  const out = approve(req, b, res, p);
  if (gcal.configured()) out.calendar = await syncCalendar(+p.id);
  return out;
}, { admin: true });
route('POST', '/api/requests/:id/decline', (req, b, res, p) => tx(() => {
  const r = db.prepare('SELECT * FROM requests WHERE id = ?').get(+p.id); if (!r) bad('That request no longer exists.', 404);
  if (r.status !== 'pending') bad('This request was already answered.', 409);
  const e = db.prepare('SELECT name FROM employees WHERE id = ?').get(r.emp);
  db.prepare(`UPDATE requests SET status='rejected', decided=?, note=? WHERE id=?`).run(Date.now(), clean(b.note, 500), r.id);
  logIt(`Declined ${r.type} leave for ${firstName(e)}`); return { ok: true };
}), { admin: true });

/* admin: publish a month of biometric attendance */
route('POST', '/api/attendance', (req, b) => tx(() => {
  const file = clean(b.file, 200) || 'upload.csv', byMonth = b.byMonth;
  if (!byMonth || typeof byMonth !== 'object') bad('Nothing to publish.');
  const ids = new Set(db.prepare('SELECT id FROM employees').all().map(r => r.id)), months = Object.keys(byMonth).sort();
  if (!months.length) bad('Nothing to publish.');
  const del = db.prepare('DELETE FROM attendance WHERE emp = ? AND date LIKE ?'), ins = db.prepare('INSERT OR REPLACE INTO attendance (emp,date,t_in,t_out) VALUES (?,?,?,?)');
  for (const ym of months) {
    if (!/^\d{4}-\d{2}$/.test(ym)) bad('One of the months in that file is not valid.');
    let people = 0, rows = 0;
    for (const [id, days] of Object.entries(byMonth[ym] || {})) {
      if (!ids.has(id)) continue;
      del.run(id, ym + '-%'); people++;
      for (const [date, p] of Object.entries(days || {})) {
        if (!validDate(date) || !date.startsWith(ym) || !TIME_RE.test(p?.in || '') || (p.out && !TIME_RE.test(p.out))) bad(`A punch on ${date} could not be read.`);
        ins.run(id, date, p.in, p.out || ''); rows++;
      }
    }
    db.prepare('INSERT INTO uploads (ym,people,rows,file,at) VALUES (?,?,?,?,?)').run(ym, people, rows, file, shortDate());
  }
  logIt(`Published attendance for ${months.join(', ')}`); return { ok: true, months };
}), { admin: true });

route('PUT', '/api/settings', (req, b) => {
  if (!TIME_RE.test(b.lateAfter || '')) bad('Enter a time like 09:15.');
  setSetting('lateAfter', b.lateAfter); return { ok: true };
}, { admin: true });

route('POST', '/api/employees/:id/comp', (req, b, res, p) => {
  const e = db.prepare('SELECT * FROM employees WHERE id = ?').get(p.id); if (!e) bad('We could not find that person.', 404);
  db.prepare('UPDATE employees SET comp = comp + 1 WHERE id = ?').run(e.id); logIt(`Gave ${firstName(e)} a comp off`); return { comp: e.comp + 1 };
}, { admin: true });

const normDate = v => { const t = String(v ?? '').trim(); let m;
  if ((m = t.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/))) { const o = `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`; return validDate(o) ? o : ''; }
  if ((m = t.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})/))) { const o = `${m[3]}-${pad(+m[2])}-${pad(+m[1])}`; return validDate(o) ? o : ''; }
  return ''; };
route('POST', '/api/employees/import', (req, b) => tx(() => {
  const list = b.people; if (!Array.isArray(list) || !list.length) bad('No people to import.');
  if (list.length > 2000) bad('That is more than 2000 people. Split the file and import in parts.');
  const seen = new Set(), num = (v, def) => (Number.isFinite(+v) && +v >= 0 && v !== '' && v !== null ? +v : def);
  const norm = list.map((p, i) => {
    const name = clean(p.name, 120); if (!name) bad(`Row ${i + 1} has no name.`);
    let id = clean(p.id, 40) || `E${101 + i}`; while (seen.has(id)) id += '_'; seen.add(id);
    const bio = clean(p.bio, 20), title = clean(p.title, 120);
    if (clean(p.dob, 40) && !normDate(p.dob)) bad(`${name}: date of birth should look like 2000-01-31 or 31/01/2000.`);
    if (clean(p.joined, 40) && !normDate(p.joined)) bad(`${name}: joining date should look like 2026-01-31 or 31/01/2026.`);
    return { id, name, title, dept: clean(p.department, 80) || teamOf(title), email: clean(p.email, 120), bio: /^\d+$/.test(bio) ? +bio : null, dob: normDate(p.dob), joined: normDate(p.joined), comp: num(p.comp_left, 0) };
  });
  for (const t of ['attendance', 'requests', 'uploads', 'log', 'employees']) db.exec(`DELETE FROM ${t}`);
  norm.forEach((e, i) => insertEmployee(e, i)); return { count: norm.length };
}), { admin: true });

route('POST', '/api/reset', () => { seed(); return { ok: true }; }, { admin: true });

/* ---------- http plumbing ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.css': 'text/css', '.js': 'text/javascript' };
const SECURITY = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'",
};
function send(res, status, data, headers = {}) {
  const body = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  res.writeHead(status, { ...SECURITY, 'Cache-Control': 'no-store', ...(typeof data === 'object' && !Buffer.isBuffer(data) ? { 'Content-Type': 'application/json; charset=utf-8' } : {}), ...headers });
  res.end(body);
}
function readBody(req, limit = 6 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new HttpError(413, 'That file is too big. Try a smaller export.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!size) return resolve({}); try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'Could not read that request.')); } });
    req.on('error', reject);
  });
}
function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  if (rel !== 'index.html' && !rel.startsWith('assets/')) return send(res, 404, 'Not found');
  const file = path.resolve(__dirname, rel);
  if (!file.startsWith(path.resolve(__dirname) + path.sep)) return send(res, 404, 'Not found');
  fs.readFile(file, (err, buf) => err ? send(res, 404, 'Not found') : send(res, 200, buf, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': rel === 'index.html' ? 'no-cache' : 'public, max-age=86400' }));
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://x');
    if (!pathname.startsWith('/api/')) return req.method === 'GET' ? serveStatic(req, res, pathname) : send(res, 405, 'Method not allowed');
    if (req.method !== 'GET' && req.headers['x-snk'] !== '1') bad('Request blocked.', 403); // CSRF guard on top of SameSite cookies
    for (const r of routes) {
      if (r.method !== req.method) continue; const m = pathname.match(r.re); if (!m) continue;
      if (r.admin) needAdmin(req);
      const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);
      return send(res, 200, await r.fn(req, body, res, m.groups || {}));
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(e); send(res, 500, { error: 'Something went wrong on our side. Try again.' });
  }
});
server.listen(PORT, HOST, () => console.log(`Snackible HR running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`));
