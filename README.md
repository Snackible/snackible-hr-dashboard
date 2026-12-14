# Snackible HR

Leave requests, balances (leave, WFH, comp offs) and monthly biometric attendance. Employees ask for time off; only the HR desk (password) approves and uploads attendance.

Runs on **Vercel** (static page in `public/`, API in `api/`) with **Postgres** (Neon) for data.

## Deploy on Vercel
1. Import the GitHub repo `Snackible/snackible-hr-dashboard` as a new Vercel project (framework: Other; no build command).
2. In the project: **Storage → Create Database → Neon (Postgres)** and connect it to this project. Vercel adds `DATABASE_URL` itself. The tables are created on the first request.
3. In **Settings → Environment Variables** add `HR_PASSWORD` (the HR desk password; do not leave the default). Redeploy.
4. Open the site, unlock the HR desk, go to **Team → Update the team list** and upload the real register CSV (id, biometric_no, name, designation, dob, joining_date, email, comp_left). Until then it shows the 2-person sample from `register.example.js`.

Optional environment variables

| What | Variable | Notes |
|---|---|---|
| HR desk password | `HR_PASSWORD` | default `HR@snackible` is public: always set your own |
| Sign-in cookie secret | `SESSION_SECRET` | optional; defaults to something derived from the password |
| Team Google Calendar | `GOOGLE_CALENDAR_ID`, `GOOGLE_KEY_JSON` | paste the whole service account key JSON into `GOOGLE_KEY_JSON` |

## Run locally
```
npm install
npm run dev        # embedded Postgres in data/local, http://localhost:3000
```
Or point `DATABASE_URL` at any Postgres and run `node dev-server.js`.

## Rules enforced by the server
- Admin sign-in is checked on the server (signed cookie, 8 hours). 5 wrong tries lock that IP for a minute.
- Only HR can approve or decline, publish attendance, add comp offs, import the team or reset.
- Requests are validated server-side: real dates, no weekends or holidays, no overlaps, enough leave, WFH limit.
- Every write needs the `X-Snk: 1` header (CSRF guard); the API only answers under `/api/`.
- "Today" is the company day in India (Asia/Kolkata), not the server's.

## Leave rules (set 14 Dec 2026)
- Probation is the first 6 months from the joining date. Leave earned: 1 a month on probation, 2.5 a month once full time.
- Leave is one pool (sick, casual and annual are no longer separate). It is credited on the 1st of each month of the calendar year; in the joining month only if the person joined on or before the 15th. No carry-over to the next year. Rules live at the top of `lib/app.js` (`LEAVE_RATE`, `PROBATION_MONTHS`).
- WFH is 1 day a month (`WFH_PER_MONTH`). **Still to be confirmed with Aditya.**
- Leave can be logged up to 7 days after the fact (for sick days); WFH and comp offs cannot be back-dated.
- The `employee_register` view in the database shows each person's date of birth, date of joining, total time in the company and probation status, always up to date.
- Biometric files can match people by `biometric_no`, `employee_id` or name.
- `register.js` (real names, birthdays) is not in the repo. Copy `register.example.js` to `register.js` locally and fill it in, or import the CSV.

## Google Calendar
Approved leave and WFH are added to one shared Google Calendar as "Name: On leave" / "Name: WFH" (no leave type or reason, since the team can read it). Set `GOOGLE_CALENDAR_ID` and `GOOGLE_KEY_JSON`, and share the calendar with the service account's email ("Make changes to events"). A Google failure never undoes an approval; use **Sync now** on the Approvals tab to retry.

## Known gaps
- Employees are not signed in: the "Signed in as" picker lets anyone act as anyone. Add per-person sign-in before putting this in front of the whole company.
