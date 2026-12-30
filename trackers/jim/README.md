# 🎿 JIM Pahalgam Ski-Course Notifier

Watches [JIM & WS Pahalgam](https://www.jawaharinstitutepahalgam.com/) and sends an **ntfy
push** when Basic or Intermediate Skiing opens for registration, when next season's batches
change, and when the site announces something. Comes with an autofill script for the sign-up
form.

Part of the [trackers monorepo](../README.md): `docker compose` commands run from `trackers/`,
and the shared `.env` lives there too.

## How JIM runs skiing bookings

Learned from the site on 30 Dec 2026:

- The **course programme PDF** comes out long before the season (2027-28's in August 2026).
  Each batch has dates, seats, fees and a status. In 2026-27's, every regular Basic
  and Intermediate batch (₹19,700) was "Full" by the end of December; the "Special" ones
  (₹33,000) still said "Available".
- "Available" there does **not** mean you can apply. The
  [sign-up form](https://www.jawaharinstitutepahalgam.com/registrations/register-new.php) has
  a course dropdown, and on that day it listed Advance Skiing but not Basic or Intermediate.
- You register for one course (name, mobile, email, password, image captcha), log in, fill
  the application and pay online.
- **Intermediate needs an "A" grade in Basic** from a recognised institute.

## What it watches, every 30 minutes

| signal | priority | when |
|---|---|---|
| 🎿 **Registration open** | urgent | a wanted course appears in the sign-up form's dropdown. Lists the season's open batches |
| 📅 **Batches changed** | high | in the season's programme: a full batch opens again, or an open batch is new or changes date, venue, fee, seats or status |
| 📢 **Announcement** | high | a new line on the home or skiing page about skiing, registration, seats or a course programme |
| 📢 **Site updated** | default | any other new line there |
| ⚠️ **Failing** | default | a part has failed for `failureAlertHours` |

Each line is pushed **once ever**. A course leaving the dropdown, or a batch that is full or
withdrawn, is only logged. A part that can't be read keeps its last good state. The first run
records a baseline and pushes nothing.

## Autofill

[`autofill/jim-autofill.user.js`](autofill/jim-autofill.user.js) fills the sign-up form: name,
mobile, email, J&K residency, and the course (Basic first, then Intermediate).

1. Tampermonkey → **Create a new script** → paste the file → save.
2. Open the sign-up form. The first time, it asks for your details and keeps them in
   Tampermonkey. **Edit my details** in its menu changes them.
3. When registration opens: choose a password, type the captcha, check, press **Register**.

It never submits by itself, because the form has a captcha. The application and payment pages
are behind the login and haven't been seen yet, so the script doesn't cover them.

## Basic course completed?

- `config.json` → `coursePattern`: delete both `basic|`.
- `autofill/jim-autofill.user.js` → `COURSES`: delete the basic pattern.

## Run / verify

```bash
docker compose up -d --build jim-notifier
docker compose exec jim-notifier node tracker.mjs --dump         # what it sees now
docker compose exec jim-notifier node tracker.mjs --test-notify  # ntfy works?
```

Outside Docker it needs `pdftotext` (poppler-utils).

## Config (`config.json`)

| key | meaning |
|---|---|
| `season` | the programme to follow, as the site's menu names it ("Course Program (2027-28)") |
| `coursePattern` | the wanted courses, matched on the dropdown and the programme's rows |
| `ignorePattern` | new lines that are never news |
| `site.pages` | pages whose new lines are announcements |
| `watch.intervalMinutes` | minutes between checks (also the healthchecks.io timeout) |
