# Snackible HR

Leave requests, balances and monthly biometric attendance. Node 22.5+ only, no `npm install` needed.

```
node server.js
```

Open http://localhost:3000

| Setting | Env var | Default |
|---|---|---|
| HR password | `HR_PASSWORD` | `HR@snackible` (change this before real use) |
| Port | `PORT` | `3000` |
| Bind address | `HOST` | `127.0.0.1` (use `0.0.0.0` to share on your network) |
| Database file | `DB_PATH` | `data/hr.db` (SQLite, created on first run from the Employee Register in `register.js`) |

PowerShell example: `$env:HR_PASSWORD='something-long'; $env:HOST='0.0.0.0'; node server.js`

## What the server enforces
- Only a signed-in HR session (httpOnly cookie, 8 hours, 5 wrong tries locks for 1 minute) can approve or decline, upload attendance, change the late time, grant comp offs, import people or reset.
- Requests are re-validated on the server: dates, working-day count, holidays, overlaps, balances. Approving re-checks the balance.
- Employees can only cancel requests that are still pending.

## Known gaps (next steps)
- Employees are not signed in: the "Signed in as" picker lets anyone act as anyone. Add per-employee login (email magic link or company SSO) before real use.
- Serve over HTTPS if shared beyond your own machine (add `Secure` to the cookie behind a proxy).
- Holidays are a fixed list in `server.js` (`HOLIDAYS`).
- Attendance upload is `.csv` only.

## Google Calendar

Approved leave is added to one shared team calendar as an all-day event ("Name: On leave" or "Name: WFH"). Leave type and reason are never sent.
Each person also gets an "Add to Google Calendar" link on their approved leave, which needs no setup.

One-time setup for the team calendar:
1. In https://console.cloud.google.com create (or pick) a project and enable **Google Calendar API**.
2. Under IAM & Admin > Service Accounts, create a service account. Open it, then Keys > Add key > JSON.
3. Save the downloaded file as `google-key.json` next to `server.js`. Keep it private; never email it or commit it.
4. In Google Calendar create a calendar such as "Snackible leave". Settings > Share with specific people: add the service account email with **Make changes to events**.
5. On the same settings page copy the **Calendar ID** (under Integrate calendar), then start the server:

```powershell
$env:GOOGLE_CALENDAR_ID='paste-the-id@group.calendar.google.com'; node server.js
```

If Google fails, the approval still stands; use **Sync now** on the HR desk. Resetting or re-importing the team does not remove events already on the calendar.
If your Workspace blocks service account keys or external sharing, a Workspace admin has to allow it.

## Leave rules (set 14 Dec 2026)
- Probation is the first 6 months from the joining date. Leave earned: 1 a month on probation, 2.5 a month once full time.
- Leave is one pool (sick, casual and annual are no longer separate). It is credited on the 1st of each month of the calendar year; in the joining month only if the person joined on or before the 15th. No carry-over to the next year. Rules live at the top of `server.js` (`LEAVE_RATE`, `PROBATION_MONTHS`).
- WFH is 1 day a month (`WFH_PER_MONTH`). **Still to be confirmed with Aditya.**
- Leave can be logged up to 7 days after the fact (for sick days); WFH and comp offs cannot be back-dated.
- The register (id, biometric number, designation, date of birth, joining date) is in `register.js`. The `employee_register` view in `hr.db` shows each person's date of birth, date of joining, total time in the company and probation status. The "Team" column is worked out from the designation.
- Biometric files can match people by `biometric_no`, `employee_id` or name.

Note: `register.js` (real names, birthdays) is not in the repo. Copy `register.example.js` to `register.js` and fill it in.
