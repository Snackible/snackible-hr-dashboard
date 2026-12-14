'use strict';
/* Puts approved leave on one shared Google Calendar, using a service account. Zero dependencies.
   Needs: GOOGLE_CALENDAR_ID, and the service account key: GOOGLE_KEY_JSON (Vercel) or the file GOOGLE_KEY_FILE (default ./google-key.json). */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CALENDAR_ID = (process.env.GOOGLE_CALENDAR_ID || '').trim();
const KEY_FILE = process.env.GOOGLE_KEY_FILE || path.join(__dirname, '..', 'google-key.json');
const API = process.env.GOOGLE_API_BASE || 'https://www.googleapis.com/calendar/v3';
const SCOPE = 'https://www.googleapis.com/auth/calendar.events';

let key = null, problem = '';
if (!CALENDAR_ID) problem = 'No calendar chosen yet (GOOGLE_CALENDAR_ID).';
else {
  try {
    const raw = (process.env.GOOGLE_KEY_JSON || '').trim(); // on Vercel: paste the key file contents (or its base64) into this env var
    key = JSON.parse(raw ? (raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8')) : fs.readFileSync(KEY_FILE, 'utf8'));
    if (!key.client_email || !key.private_key) { key = null; problem = 'The key file is not a service account key.'; }
  } catch { problem = 'The service account key file was not found or could not be read.'; }
}

const b64 = v => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
let cached = { token: '', until: 0 };
async function accessToken() {
  if (cached.token && Date.now() < cached.until) return cached.token;
  const now = Math.floor(Date.now() / 1000), uri = key.token_uri || 'https://oauth2.googleapis.com/token';
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: key.client_email, scope: SCOPE, aud: uri, iat: now, exp: now + 3600 })}`;
  const assertion = `${unsigned}.${crypto.sign('RSA-SHA256', Buffer.from(unsigned), key.private_key).toString('base64url')}`;
  const res = await fetch(uri, {
    method: 'POST', signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  if (!res.ok) throw new Error(`Google sign-in failed (${res.status}). Check the key file.`);
  const j = await res.json();
  cached = { token: j.access_token, until: Date.now() + (j.expires_in - 60) * 1000 };
  return cached.token;
}

const nextDay = s => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };

/* Deliberately says only "On leave" or "WFH": the whole team can read this calendar,
   so leave type (e.g. sick) and the person's reason stay inside the HR app. */
async function addLeave({ id, emp, name, type, from, to }) {
  if (!key) throw new Error(problem);
  // Same request always gets the same event id, so retrying never creates a duplicate.
  const eventId = 'snk' + crypto.createHash('sha1').update(`${id}|${emp}|${from}|${to}|${type}`).digest('hex');
  const res = await fetch(`${API}/calendars/${encodeURIComponent(CALENDAR_ID)}/events`, {
    method: 'POST', signal: AbortSignal.timeout(8000),
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: eventId, summary: `${name}: ${type === 'wfh' ? 'WFH' : 'On leave'}`,
      start: { date: from }, end: { date: nextDay(to) }, transparency: 'transparent',
    }),
  });
  if (res.ok || res.status === 409) return; // 409 = already on the calendar
  if (res.status === 403 || res.status === 404) throw new Error(`Google refused the calendar. Share it with ${key.client_email} ("Make changes to events") and check the calendar ID.`);
  throw new Error(`Google Calendar answered ${res.status}. Try Sync again in a minute.`);
}

module.exports = { addLeave, configured: () => !!key, problem: () => problem };
