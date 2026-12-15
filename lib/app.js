'use strict';
/* Snackible HR API as one request handler: used by the Vercel function (api/[...path].js) and the local server.js.
   Data lives in Postgres (lib/db.js). Env: DATABASE_URL, HR_PASSWORD, optional SESSION_SECRET, GOOGLE_CALENDAR_ID, GOOGLE_KEY_JSON. */
const crypto = require('node:crypto');
const { pool, tx, persistent } = require('./db');
const gcal = require('./gcal');
/* team list: REGISTER_JSON env var (JSON or base64 JSON array), else the private register.js, else the 2-person sample */
const REGISTER = (() => {
  const raw = (process.env.REGISTER_JSON || '').trim();
  if (raw) { try { return JSON.parse(raw.startsWith('[') ? raw : Buffer.from(raw, 'base64').toString('utf8')); } catch (e) { console.error('REGISTER_JSON could not be read:', e.message); } }
  try { return require('../register'); } catch {}
  try { return require('../register.public'); } catch { return require('../register.example'); }
})(); // real register.js is private and not in git

const HR_PASSWORD = process.env.HR_PASSWORD || 'HR@snackible';
const SECRET = process.env.SESSION_SECRET || 'snk:' + HR_PASSWORD; // changing the password signs everyone out
const SESSION_MS = 8 * 3600 * 1000;
const COOKIE = 'snk_admin';
const TZ = 'Asia/Kolkata';

/* Leave rules (from HR, 14 Dec 2026). Leave accrues on the 1st of each month of the calendar year, no carry-over.
   WFH_PER_MONTH is provisional: to be confirmed with Aditya. */
const PROBATION_MONTHS = 6;
const LEAVE_RATE = { probation: 1, fulltime: 2.5 }; // leaves earned per month
const WFH_PER_MONTH = 1;
const BACKDATE_DAYS = 7; // leave (e.g. sick) can be logged up to this many days after the fact
const TYPES = ['leave', 'wfh', 'comp'];
const LABEL = { leave: 'leave', wfh: 'WFH', comp: 'a comp off' };
const DEFAULT_HOLIDAYS = { '2026-12-25': 'Christmas Day', '2027-01-01': "New Year's Day", '2027-01-26': 'Republic Day' };
const HOLIDAYS = { ...DEFAULT_HOLIDAYS }; // refreshed from the holidays table on every request, so HR can add days

/* ---------- helpers ---------- */
const pad = n => String(n).padStart(2, '0');
const isoOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseD = s => new Date(s + 'T00:00:00');
const isWeekend = d => d.getDay() % 6 === 0;
const todayS = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()); // company calendar day, not the server's
const shortDate = () => new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: TZ });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/, TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const validDate = s => typeof s === 'string' && DATE_RE.test(s) && isoOf(parseD(s)) === s;
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg, status = 400) => { throw new HttpError(status, msg); };
const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const firstName = e => e.name.split(' ')[0];
const one = async (c, sql, p) => (await c.query(sql, p)).rows[0];
const all = async (c, sql, p) => (await c.query(sql, p)).rows;
const logIt = (c, text, kind = '', emp = '') => c.query('INSERT INTO log (text, at, ts, kind, emp) VALUES ($1, $2, $3, $4, $5)', [text, shortDate(), Date.now(), kind, emp]);
async function reloadHolidays() { const rows = await all(pool, 'SELECT d, name FROM holidays'); for (const k of Object.keys(HOLIDAYS)) delete HOLIDAYS[k]; for (const r of rows) HOLIDAYS[r.d] = r.name; }
const getSetting = async (c, k) => (await one(c, 'SELECT v FROM settings WHERE k = $1', [k]))?.v;
const setSetting = (c, k, v) => c.query('INSERT INTO settings (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = excluded.v', [k, v]);

function workingDays(from, to) {
  let n = 0;
  for (const d = parseD(from), end = parseD(to); d <= end; d.setDate(d.getDate() + 1)) if (!isWeekend(d) && !HOLIDAYS[isoOf(d)]) n++;
  return n;
}

/* ---------- leave rules ---------- */
function addMonths(s, n) {
  const d = parseD(s), day = d.getDate(); d.setDate(1); d.setMonth(d.getMonth() + n);
  d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); return isoOf(d);
}
const statusOn = (e, dateS) => (!e.joined || dateS >= addMonths(e.joined, PROBATION_MONTHS) ? 'fulltime' : 'probation');
/* leaves earned so far this calendar year: credited on the 1st of each month; in the joining month only if joined on or before the 15th */
function accrualMonths(e, today = todayS()) {
  const year = today.slice(0, 4), upTo = +today.slice(5, 7), out = [];
  for (let m = 1; m <= upTo; m++) {
    const ym = `${year}-${pad(m)}`; let when = ym + '-01';
    if (e.joined) {
      if (e.joined.slice(0, 7) > ym) continue;
      if (e.joined.slice(0, 7) === ym) { if (+e.joined.slice(8) > 15) continue; when = e.joined; }
    }
    out.push({ ym, n: LEAVE_RATE[statusOn(e, when)] });
  }
  return out;
}
const accrued = (e, today = todayS()) => accrualMonths(e, today).reduce((a, x) => a + x.n, 0);
const lastOfMonth = ym => isoOf(new Date(+ym.slice(0, 4), +ym.slice(5, 7), 0));
const monthsBetween = (from, to) => { const out = []; for (let d = new Date(+from.slice(0, 4), +from.slice(5, 7) - 1, 1); isoOf(d).slice(0, 7) <= to.slice(0, 7); d.setMonth(d.getMonth() + 1)) out.push(isoOf(d).slice(0, 7)); return out; };
const daysIn = (from, to, ym) => { const a = from > ym + '-01' ? from : ym + '-01', b = to < lastOfMonth(ym) ? to : lastOfMonth(ym); return a <= b ? workingDays(a, b) : 0; };
const leaveUsed = async (c, empId, year) => (await one(c, `SELECT COALESCE(SUM(days),0)::float AS n FROM requests WHERE emp=$1 AND type='leave' AND status='approved' AND from_d LIKE $2`, [empId, year + '-%'])).n;
async function wfhUsed(c, empId, ym, statuses, exceptId = 0) {
  const rows = await all(c, `SELECT from_d, to_d FROM requests WHERE emp=$1 AND type='wfh' AND id <> $2 AND status = ANY($3) AND from_d <= $4 AND to_d >= $5`, [empId, exceptId, statuses, lastOfMonth(ym), ym + '-01']);
  return rows.reduce((n, r) => n + daysIn(r.from_d, r.to_d, ym), 0);
}
/* why this request can't be granted, or '' if it can */
async function shortfall(c, e, r, statuses, exceptId = 0) {
  if (r.type === 'comp') return e.comp < r.days ? `only ${e.comp} comp off${e.comp === 1 ? '' : 's'} available` : '';
  if (r.type === 'leave') { const have = accrued(e) - await leaveUsed(c, e.id, todayS().slice(0, 4)); return r.days > have ? `only ${have} leave${have === 1 ? '' : 's'} earned so far` : ''; }
  for (const ym of monthsBetween(r.from, r.to)) {
    const want = daysIn(r.from, r.to, ym), used = await wfhUsed(c, e.id, ym, statuses, exceptId);
    if (want + used > WFH_PER_MONTH) { const mo = new Date(ym + '-01T00:00:00').toLocaleDateString('en-GB', { month: 'long' }); return used ? `you already have WFH in ${mo} (the limit is ${WFH_PER_MONTH} a month)` : `WFH is ${WFH_PER_MONTH} day a month, so ${mo} cannot take ${want}`; }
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

/* ---------- schema + first-run seed (idempotent; safe to run on every cold start) ---------- */
const insertEmployee = (c, e, pos) => c.query('INSERT INTO employees (id,name,title,dept,email,bio_no,dob,joined,comp,pos) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
  [e.id, e.name, e.title || '', e.dept ?? teamOf(e.title || ''), e.email || '', e.bio ?? null, e.dob || '', e.joined || '', e.comp || 0, pos]);
async function seed(c) {
  await c.query('TRUNCATE attendance, requests, uploads, log, employees RESTART IDENTITY');
  for (const [i, p] of REGISTER.entries()) await insertEmployee(c, p, i);
  await setSetting(c, 'lateAfter', '09:15');
}
let booted;
const ready = () => (booted ||= tx(async c => {
  await c.query('SELECT pg_advisory_xact_lock(7413)');
  await c.query(`
    CREATE TABLE IF NOT EXISTS employees (id TEXT PRIMARY KEY, name TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', dept TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
      bio_no INTEGER, dob TEXT NOT NULL DEFAULT '', joined TEXT NOT NULL DEFAULT '', comp DOUBLE PRECISION NOT NULL DEFAULT 0, pos INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS requests (id SERIAL PRIMARY KEY, emp TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE, type TEXT NOT NULL, from_d TEXT NOT NULL, to_d TEXT NOT NULL,
      days DOUBLE PRECISION NOT NULL, status TEXT NOT NULL DEFAULT 'pending', reason TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', decided BIGINT, on_calendar INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS attendance (emp TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE, date TEXT NOT NULL, t_in TEXT NOT NULL, t_out TEXT NOT NULL DEFAULT '', PRIMARY KEY (emp, date));
    CREATE TABLE IF NOT EXISTS uploads (id SERIAL PRIMARY KEY, ym TEXT NOT NULL, people INTEGER NOT NULL, rows INTEGER NOT NULL, file TEXT NOT NULL, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS log (id SERIAL PRIMARY KEY, text TEXT NOT NULL, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS login_fails (ip TEXT PRIMARY KEY, n INTEGER NOT NULL, until_ms BIGINT NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS holidays (d TEXT PRIMARY KEY, name TEXT NOT NULL);
    ALTER TABLE requests ADD COLUMN IF NOT EXISTS created BIGINT;
    ALTER TABLE log ADD COLUMN IF NOT EXISTS ts BIGINT;
    ALTER TABLE log ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT '';
    ALTER TABLE log ADD COLUMN IF NOT EXISTS emp TEXT NOT NULL DEFAULT '';
    CREATE INDEX IF NOT EXISTS requests_emp_status ON requests (emp, status);
    CREATE INDEX IF NOT EXISTS requests_status_from ON requests (status, from_d);
    CREATE INDEX IF NOT EXISTS attendance_date ON attendance (date);
    CREATE INDEX IF NOT EXISTS employees_bio_no ON employees (bio_no);
    DROP VIEW IF EXISTS employee_register;
    CREATE VIEW employee_register AS
    SELECT e.id AS "Id", e.bio_no AS "Biometric No", e.name AS "Employee Name", e.title AS "Designation", e.dob AS "Date of Birth", e.joined AS "Date of Joining",
      u.m AS "Total Months in Company", (u.m / 12)::text || ' yr ' || (u.m % 12)::text || ' mo' AS "Total Time in Company",
      CASE WHEN e.joined::date + interval '${PROBATION_MONTHS} months' <= t.d THEN 'Full Time' ELSE 'Probation' END AS "Status"
    FROM employees e
    CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE '${TZ}')::date AS d) t
    CROSS JOIN LATERAL (SELECT (extract(year FROM age(t.d, e.joined::date)) * 12 + extract(month FROM age(t.d, e.joined::date)))::int AS m) u
    WHERE e.joined <> '' ORDER BY e.pos;`);
  if (!(await one(c, 'SELECT COUNT(*)::int AS n FROM employees')).n) await seed(c);
  if (!(await getSetting(c, 'lateAfter'))) await setSetting(c, 'lateAfter', '09:15');
  if (!(await one(c, 'SELECT COUNT(*)::int AS n FROM holidays')).n) for (const [d, name] of Object.entries(DEFAULT_HOLIDAYS)) await c.query('INSERT INTO holidays (d, name) VALUES ($1, $2)', [d, name]);
}).catch(e => { booted = null; throw e; }));

/* ---------- read model ---------- */
async function state() {
  const today = todayS(), year = today.slice(0, 4), ym = today.slice(0, 7);
  const [emps, reqs, att, uploads, log, lateAfter, usedRows, wfhRows] = await Promise.all([
    all(pool, 'SELECT * FROM employees ORDER BY pos, id'), all(pool, 'SELECT * FROM requests ORDER BY id'), all(pool, 'SELECT * FROM attendance ORDER BY date'),
    all(pool, 'SELECT ym,people,rows,file,at FROM uploads ORDER BY id'), all(pool, 'SELECT text,at,ts,kind,emp FROM log ORDER BY id DESC LIMIT 60'), getSetting(pool, 'lateAfter'),
    all(pool, `SELECT emp, SUM(days)::float AS n FROM requests WHERE type='leave' AND status='approved' AND from_d LIKE $1 GROUP BY emp`, [year + '-%']),
    all(pool, `SELECT emp, from_d, to_d FROM requests WHERE type='wfh' AND status='approved' AND from_d <= $1 AND to_d >= $2`, [lastOfMonth(ym), ym + '-01']),
  ]);
  const used = Object.fromEntries(usedRows.map(r => [r.emp, r.n]));
  const wfh = {}; for (const r of wfhRows) wfh[r.emp] = (wfh[r.emp] || 0) + daysIn(r.from_d, r.to_d, ym);
  const usedBy = {}; // approved leave days per person per month of this year, for the leave ledger
  for (const r of reqs) if (r.type === 'leave' && r.status === 'approved') for (const m of monthsBetween(r.from_d, r.to_d)) if (m.startsWith(year)) { const u = (usedBy[r.emp] ||= {}); u[m] = (u[m] || 0) + daysIn(r.from_d, r.to_d, m); }
  const employees = emps.map(e => {
    const x = { id: e.id, joined: e.joined }, status = statusOn(x, today), t = tenure(e.joined, today);
    return { id: e.id, name: e.name, title: e.title, dept: e.dept, email: e.email, bio: e.bio_no, dob: e.dob, joined: e.joined,
      tenure: t.text, tenureMonths: t.months, status, probationEnds: e.joined ? addMonths(e.joined, PROBATION_MONTHS) : '', rate: LEAVE_RATE[status],
      leave: { t: accrued(x, today), u: used[e.id] || 0 }, ledger: accrualMonths(x, today).map(a => ({ ym: a.ym, earned: a.n, used: (usedBy[e.id] || {})[a.ym] || 0 })), wfh: { t: WFH_PER_MONTH, u: wfh[e.id] || 0 }, comp: e.comp };
  });
  const requests = reqs.map(r => {
    const o = { id: r.id, emp: r.emp, type: r.type, from: r.from_d, to: r.to_d, days: r.days, status: r.status, reason: r.reason, created: Number(r.created) || 0 };
    if (r.note) o.note = r.note; if (r.decided) o.decided = Number(r.decided); if (r.on_calendar) o.onCalendar = true; return o; });
  const attendance = {};
  for (const a of att) ((attendance[a.date.slice(0, 7)] ||= {})[a.emp] ||= {})[a.date] = { in: a.t_in, out: a.t_out };
  return { employees, requests, attendance, uploads, log, settings: { lateAfter }, holidays: HOLIDAYS, today,
    rules: { probationMonths: PROBATION_MONTHS, leaveRate: LEAVE_RATE, wfhPerMonth: WFH_PER_MONTH }, calendar: { connected: gcal.configured() }, storage: { persistent } };
}

/* ---------- admin auth: signed cookie, so it works across serverless instances ---------- */
const hmac = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
const sameStr = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };
const passwordOk = pw => sameStr(hmac('pw:' + String(pw ?? '')), hmac('pw:' + HR_PASSWORD));
const makeToken = () => { const exp = String(Date.now() + SESSION_MS); return `${exp}.${hmac('s:' + exp)}`; };
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]).map(([k, ...v]) => [k, v.join('=')]));
function isAdmin(req) {
  const [exp, sig] = (cookies(req)[COOKIE] || '').split('.');
  return !!(exp && sig && +exp > Date.now() && sameStr(sig, hmac('s:' + exp)));
}
const needAdmin = req => { if (!isAdmin(req)) bad('HR desk is locked. Sign in with the HR password.', 401); };
const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '?').split(',')[0].trim();
const cookieFlags = req => `HttpOnly; SameSite=Strict; Path=/${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;

/* ---------- handlers ---------- */
const routes = [];
const route = (method, pattern, fn, { admin = false } = {}) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn, admin });

route('GET', '/api/state', () => state());
route('GET', '/api/admin/session', req => ({ admin: isAdmin(req) }));

route('POST', '/api/admin/login', async (req, body, res) => {
  const ip = clientIp(req), f = await one(pool, 'SELECT n, until_ms FROM login_fails WHERE ip = $1', [ip]);
  if (f && f.until_ms > Date.now()) bad(`Too many tries. Wait ${Math.ceil((f.until_ms - Date.now()) / 1000)} seconds and try again.`, 429);
  if (!passwordOk(body.password)) {
    const n = (f?.n || 0) + 1;
    await pool.query('INSERT INTO login_fails (ip, n, until_ms) VALUES ($1,$2,$3) ON CONFLICT (ip) DO UPDATE SET n = excluded.n, until_ms = excluded.until_ms', [ip, n, n >= 5 ? Date.now() + 60000 : 0]);
    bad("That password didn't match. Check it and try again.", 401);
  }
  await pool.query('DELETE FROM login_fails WHERE ip = $1', [ip]);
  res.setHeader('Set-Cookie', `${COOKIE}=${makeToken()}; ${cookieFlags(req)}; Max-Age=${SESSION_MS / 1000}`);
  return { admin: true };
});
route('POST', '/api/admin/logout', (req, body, res) => { res.setHeader('Set-Cookie', `${COOKIE}=; ${cookieFlags(req)}; Max-Age=0`); return { admin: false }; });

/* employee: create a request */
route('POST', '/api/requests', (req, b) => tx(async c => {
  const e = await one(c, 'SELECT * FROM employees WHERE id = $1 FOR UPDATE', [clean(b.emp, 60)]); if (!e) bad('We could not find that person.', 404);
  const type = b.type, from = b.from, to = b.to;
  if (!TYPES.includes(type)) bad('Pick a kind of time off.');
  if (!validDate(from) || !validDate(to)) bad('Pick valid dates.');
  if (to < from) bad('Your end date is before your start date.');
  const earliest = type === 'leave' ? isoOf(new Date(parseD(todayS()).getTime() - BACKDATE_DAYS * 864e5)) : todayS();
  if (from < earliest) bad(type === 'leave' ? `Leave can be logged up to ${BACKDATE_DAYS} days after the fact. Those dates are earlier than that.` : 'Those dates are in the past. Pick today or later.');
  const days = workingDays(from, to);
  if (days === 0) bad('Those dates are all weekend or holiday, so nothing would be used.');
  const clash = await one(c, `SELECT type, from_d, to_d FROM requests WHERE emp=$1 AND status<>'rejected' AND from_d<=$2 AND $3<=to_d LIMIT 1`, [e.id, to, from]);
  if (clash) bad(`You already have ${clash.type} leave on ${clash.from_d}${clash.to_d !== clash.from_d ? ' to ' + clash.to_d : ''}.`, 409);
  const why = await shortfall(c, e, { type, from, to, days }, ['approved', 'pending']);
  if (why) bad(`That's ${days} working day${days > 1 ? 's' : ''}, but ${why}.`, 409);
  const r = await one(c, 'INSERT INTO requests (emp,type,from_d,to_d,days,reason,created) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [e.id, type, from, to, days, clean(b.reason, 500), Date.now()]);
  await logIt(c, `${firstName(e)} asked for ${LABEL[type]} (${days} day${days > 1 ? 's' : ''})`, 'request', e.id);
  return { id: r.id, days };
}));

/* employee: cancel their own pending request */
route('DELETE', '/api/requests/:id', async (req, b, res, p) => {
  const r = await one(pool, 'SELECT status, emp FROM requests WHERE id = $1', [+p.id]); if (!r) bad('That request is already gone.', 404);
  if (r.status !== 'pending') bad('HR has already answered this one, so it can no longer be cancelled.', 409);
  await pool.query(`DELETE FROM requests WHERE id = $1 AND status = 'pending'`, [+p.id]);
  await pool.query('INSERT INTO log (text, at, ts, kind, emp) VALUES ($1,$2,$3,$4,$5)', ['A pending request was cancelled', shortDate(), Date.now(), 'cancelled', r.emp]); return { ok: true };
});

/* shared Google Calendar: approved leave that isn't on it yet. A Google failure never undoes an approval. */
async function syncCalendar(onlyId) {
  const rows = await all(pool, `SELECT r.id, r.emp, e.name, r.type, r.from_d, r.to_d FROM requests r JOIN employees e ON e.id = r.emp
    WHERE r.status='approved' AND r.on_calendar=0 AND r.to_d >= $1 ${onlyId ? 'AND r.id = $2' : ''} ORDER BY r.from_d`, onlyId ? [todayS(), onlyId] : [todayS()]);
  let added = 0;
  for (const r of rows) {
    try { await gcal.addLeave({ id: r.id, emp: r.emp, name: r.name, type: r.type, from: r.from_d, to: r.to_d }); }
    catch (e) { console.error('Calendar sync:', e.message); return { added, failed: rows.length - added, error: e.message }; }
    await pool.query('UPDATE requests SET on_calendar=1 WHERE id=$1', [r.id]); added++;
  }
  return { added, failed: 0 };
}
route('POST', '/api/calendar/sync', () => { if (!gcal.configured()) bad(gcal.problem(), 409); return syncCalendar(); }, { admin: true });

/* admin: decide */
const approve = p => tx(async c => {
  const r = await one(c, 'SELECT * FROM requests WHERE id = $1 FOR UPDATE', [+p.id]); if (!r) bad('That request no longer exists.', 404);
  if (r.status !== 'pending') bad('This request was already answered.', 409);
  const e = await one(c, 'SELECT * FROM employees WHERE id = $1 FOR UPDATE', [r.emp]);
  const why = await shortfall(c, e, { type: r.type, from: r.from_d, to: r.to_d, days: r.days }, ['approved'], r.id);
  if (why) bad(`${firstName(e)} can't take this: ${why}. Decline it, or ask for fewer days.`, 409);
  if (r.type === 'comp') await c.query('UPDATE employees SET comp = comp - $1 WHERE id = $2', [r.days, e.id]);
  await c.query(`UPDATE requests SET status='approved', decided=$1 WHERE id=$2`, [Date.now(), r.id]);
  await logIt(c, `Approved ${LABEL[r.type]} for ${firstName(e)}`, 'approved', e.id); return { ok: true };
});
route('POST', '/api/requests/:id/approve', async (req, b, res, p) => {
  const out = await approve(p);
  if (gcal.configured()) out.calendar = await syncCalendar(+p.id);
  return out;
}, { admin: true });
route('POST', '/api/requests/:id/decline', (req, b, res, p) => tx(async c => {
  const r = await one(c, 'SELECT * FROM requests WHERE id = $1 FOR UPDATE', [+p.id]); if (!r) bad('That request no longer exists.', 404);
  if (r.status !== 'pending') bad('This request was already answered.', 409);
  const e = await one(c, 'SELECT name FROM employees WHERE id = $1', [r.emp]);
  await c.query(`UPDATE requests SET status='rejected', decided=$1, note=$2 WHERE id=$3`, [Date.now(), clean(b.note, 500), r.id]);
  await logIt(c, `Declined ${LABEL[r.type]} for ${firstName(e)}`, 'declined', r.emp); return { ok: true };
}), { admin: true });

/* admin: publish a month of biometric attendance */
route('POST', '/api/attendance', (req, b) => tx(async c => {
  const file = clean(b.file, 200) || 'upload.csv', byMonth = b.byMonth;
  if (!byMonth || typeof byMonth !== 'object') bad('Nothing to publish.');
  const ids = new Set((await all(c, 'SELECT id FROM employees')).map(r => r.id)), months = Object.keys(byMonth).sort();
  if (!months.length) bad('Nothing to publish.');
  for (const ym of months) {
    if (!/^\d{4}-\d{2}$/.test(ym)) bad('One of the months in that file is not valid.');
    let people = 0, rows = 0;
    for (const [id, days] of Object.entries(byMonth[ym] || {})) {
      if (!ids.has(id)) continue;
      await c.query('DELETE FROM attendance WHERE emp = $1 AND date LIKE $2', [id, ym + '-%']); people++;
      const d = [], ti = [], to = [];
      for (const [date, p] of Object.entries(days || {})) {
        if (!validDate(date) || !date.startsWith(ym) || !TIME_RE.test(p?.in || '') || (p.out && !TIME_RE.test(p.out))) bad(`A punch on ${date} could not be read.`);
        d.push(date); ti.push(p.in); to.push(p.out || ''); rows++;
      }
      if (d.length) await c.query('INSERT INTO attendance (emp,date,t_in,t_out) SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[]) ON CONFLICT (emp,date) DO UPDATE SET t_in = excluded.t_in, t_out = excluded.t_out', [id, d, ti, to]);
    }
    await c.query('INSERT INTO uploads (ym,people,rows,file,at) VALUES ($1,$2,$3,$4,$5)', [ym, people, rows, file, shortDate()]);
  }
  await logIt(c, `Published attendance for ${months.join(', ')}`, 'attendance'); return { ok: true, months };
}), { admin: true });

route('PUT', '/api/settings', async (req, b) => {
  if (!TIME_RE.test(b.lateAfter || '')) bad('Enter a time like 09:15.');
  await setSetting(pool, 'lateAfter', b.lateAfter); return { ok: true };
}, { admin: true });

route('POST', '/api/employees/:id/comp', (req, b, res, p) => tx(async c => {
  const e = await one(c, 'UPDATE employees SET comp = comp + 1 WHERE id = $1 RETURNING *', [p.id]); if (!e) bad('We could not find that person.', 404);
  await logIt(c, `Gave ${firstName(e)} a comp off`, 'comp', e.id); return { comp: e.comp };
}), { admin: true });

const normDate = v => { const t = String(v ?? '').trim(); let m;
  if ((m = t.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/))) { const o = `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`; return validDate(o) ? o : ''; }
  if ((m = t.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})/))) { const o = `${m[3]}-${pad(+m[2])}-${pad(+m[1])}`; return validDate(o) ? o : ''; }
  return ''; };
route('POST', '/api/employees/import', (req, b) => tx(async c => {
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
  await c.query('TRUNCATE attendance, requests, uploads, log, employees RESTART IDENTITY');
  for (const [i, e] of norm.entries()) await insertEmployee(c, e, i);
  return { count: norm.length };
}), { admin: true });

route('POST', '/api/holidays', async (req, b) => {
  const d = clean(b.date, 10), name = clean(b.name, 60);
  if (!validDate(d)) bad('Pick a valid date for the holiday.'); if (!name) bad('Give the holiday a name.');
  await pool.query('INSERT INTO holidays (d, name) VALUES ($1,$2) ON CONFLICT (d) DO UPDATE SET name = excluded.name', [d, name]);
  await logIt(pool, `Added holiday: ${name} (${d})`, 'holiday'); await reloadHolidays(); return { ok: true };
}, { admin: true });
route('DELETE', '/api/holidays/:date', async (req, b, res, p) => {
  const gone = await one(pool, 'DELETE FROM holidays WHERE d = $1 RETURNING name', [p.date]); if (!gone) bad('That holiday is already gone.', 404);
  await logIt(pool, `Removed holiday: ${gone.name} (${p.date})`, 'holiday'); await reloadHolidays(); return { ok: true };
}, { admin: true });

route('POST', '/api/reset', () => tx(async c => { await seed(c); return { ok: true }; }), { admin: true });

/* ---------- http plumbing ---------- */
const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store' };
function send(res, status, data) {
  res.writeHead(status, { ...SECURITY, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data));
}
async function readBody(req, limit = 4 * 1024 * 1024) {
  let size = 0; const chunks = [];
  for await (const ch of req) { size += ch.length; if (size > limit) throw new HttpError(413, 'That file is too big. Try a smaller export.'); chunks.push(ch); }
  if (!size) { const pre = req.body; return pre && typeof pre === 'object' ? pre : {}; } // some hosts pre-read the body
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'Could not read that request.'); }
}
async function handler(req, res) {
  try {
    const u = new URL(req.url, 'http://x'), p = u.searchParams.get('__p');
    const pathname = p !== null ? '/api/' + p.replace(/^\/+/, '') : u.pathname; // on Vercel the path arrives as ?__p=
    if (req.method !== 'GET' && req.headers['x-snk'] !== '1') bad('Request blocked.', 403); // CSRF guard on top of SameSite cookies
    await ready(); await reloadHolidays();
    for (const r of routes) {
      if (r.method !== req.method) continue; const m = pathname.replace(/\/+$/, '').match(r.re); if (!m) continue;
      if (r.admin) needAdmin(req);
      const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);
      return send(res, 200, await r.fn(req, body, res, m.groups || {}));
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(e); if (e.status === 503) return send(res, 503, { error: e.message });
    send(res, 500, { error: `Something went wrong on our side (${String(e.code || e.name)}: ${String(e.message).replace(/\w+:\/\/\S+/g, '[url]').slice(0, 160)}). Try again.` }); // TODO remove detail once stable
  }
}
module.exports = { handler, ready };
