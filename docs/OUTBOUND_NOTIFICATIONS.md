# Outbound Notifications — Appointment Reminders (Phase 7)

Reminders are **off by default** (`REMINDERS_ENABLED=false`): they send SMS
to patients, which costs money and, in India, needs DLT approval first.

## How it works

Every `REMINDER_SWEEP_MINUTES` (5) the backend:

1. **Schedules.** Reads booked / rescheduled appointments from the HMS adapter
   for the coming days. For each appointment and each offset in
   `REMINDER_OFFSETS_HOURS` (default `24,2`) that has become due, it creates one
   `NotificationLog` row. If several offsets are due at once (a booking made 3
   hours ahead), only the nearest is sent; the others are recorded as
   `skipped — superseded`. Nothing is sent within 15 minutes of the appointment.
2. **Prevents duplicates.** Each row has a unique `DedupeKey`
   (`appointment_reminder:<channel>:<appointment>:<offset>:<date>T<time>`),
   enforced by a unique index — running the sweep twice, or on two instances,
   cannot create a second reminder. A rescheduled appointment has a new
   date/time and so gets fresh reminders.
3. **Respects preferences and quiet hours.** `Patients.SmsOptIn = 0` → skipped
   (opted out). Invalid number → skipped. During `REMINDER_QUIET_HOURS`
   (default 21–8, hospital time `HOSPITAL_UTC_OFFSET`, default +05:30) the
   reminder waits until the quiet hours end, or is skipped if that would be
   too close to the appointment.
4. **Sends** due rows. A row is claimed (`queued → sending`) with a
   conditional update before sending, so two instances cannot send the same
   row.
5. **Retries** failures after 5, 15, 60 minutes, up to `REMINDER_MAX_ATTEMPTS`
   (3) → `failed`. Permanent refusals (no DLT template, opted out) are not retried.
6. **Tracks delivery.** Twilio's status callback
   (`POST /api/notifications/sms/status`, signed) moves rows to `delivered` /
   `undelivered` / `failed` with the provider error code.

Statuses: `queued`, `sending`, `sent`, `delivered`, `undelivered`, `failed`, `skipped`.

## Opt-out

- Inbound SMS **STOP** (also UNSUBSCRIBE, CANCEL, நிறுத்து, vendam) →
  `SmsOptIn = 0`, `OptedOutAt` set, reminders still queued for that number
  are skipped, and the patient gets a confirmation. **START** turns reminders
  back on. Point the Twilio number's *A message comes in* webhook to
  `POST /api/notifications/sms/inbound`.
- Staff: `PATCH /api/notifications/preferences/:patientId { smsOptIn, voiceOptIn }` (`patients:write`).
- Opt-out covers reminders. Messages the caller asks for during a call
  (booking confirmation, lab-report code and link) are still sent.
- Every opt-in/opt-out change is audited.

## Voice reminder calls (optional)

`REMINDER_VOICE_ENABLED=true` plus a patient with `VoiceReminderOptIn = 1`
(default 0) adds a call for the nearest reminder. Twilio calls the patient
from `TWILIO_CALLER_ID`; answering machines hear only "please call us back"
(nothing personal on voicemail); a person hears the reminder, can press 1 to
repeat or 9 to be connected to staff (backup chain).

## India DLT

Every SMS type has a template key:

| Key | Message |
|---|---|
| `appointment_reminder` | reminder (this phase) |
| `appointment_details` | booking confirmation / existing booking (voice assistant) |
| `lab_otp` | lab report one-time code |
| `lab_link` | lab report link |

After the hospital registers the templates on the operator DLT portal:

- put each approved template id in `NOTIFY_DLT_TEMPLATE_<KEY>`;
- for the reminder, put the approved wording in
  `NOTIFY_TEMPLATE_APPOINTMENT_REMINDER` using `{org} {doctor} {department}
  {date} {time} {ref} {optout}` where the template has variables;
- set `SMS_REQUIRE_DLT=true` — from then on, a message type without a
  template id is **not sent** (instead of being silently dropped by the operator);
- register the sender id (header) and use it as `TWILIO_SMS_FROM`.

The texts of `appointment_details`, `lab_otp` and `lab_link` are fixed in code
(`hospital-tools.service.ts`, `lab-report-access.service.ts`); register them
exactly as written, or change the code to the approved wording.

## Staff page

**Hospital IVR → Reminders** (`notifications:read`): settings summary (on/off,
offsets, quiet hours, SMS/DLT readiness), the log with status filter (numbers
masked), and **Run now** (`notifications:write`).

## Configuration

| Variable | Default |
|---|---|
| `REMINDERS_ENABLED` | `false` |
| `REMINDER_OFFSETS_HOURS` | `24,2` |
| `REMINDER_SWEEP_MINUTES` | `5` |
| `REMINDER_QUIET_HOURS` | `21-8` |
| `HOSPITAL_UTC_OFFSET` | `+05:30` |
| `REMINDER_MAX_ATTEMPTS` | `3` |
| `REMINDER_VOICE_ENABLED` | `false` |
| `SMS_REQUIRE_DLT` | `false` (set `true` in India production) |
| `NOTIFY_TEMPLATE_APPOINTMENT_REMINDER` | built-in English text |
| `NOTIFY_DLT_TEMPLATE_<KEY>` | — |
| `NOTIFY_OPT_OUT_TEXT` | ` Reply STOP to stop reminders.` |

Database: `database/mssql/011_notifications.sql` (`NotificationLog`, patient
preference columns). Retention type `notification_log` (365 days).

External HMS: the adapter needs `GET /appointments?from=&to=&status=booked`
returning `patientId`, `patientPhone`, `doctorName`, `department`, `date`,
`time` (and optionally `smsOptIn`, `voiceOptIn`). STOP/START updates the
platform's own `Patients` table, so with an external HMS the HMS must also
receive opt-outs (integration task).

## Manual steps (blockers)

1. DLT: register principal entity, sender header and the four templates; set the ids and `SMS_REQUIRE_DLT=true`.
2. Twilio number: *A message comes in* → `https://<host>/api/notifications/sms/inbound`.
3. Decide offsets and quiet hours with the hospital; then `REMINDERS_ENABLED=true`.
4. Optional: decide whether to offer reminder calls (`REMINDER_VOICE_ENABLED`).
5. Before enabling, check **Run now** on a staging copy: the local sample data contains real-looking numbers — do not run against data whose numbers belong to real people unless they are real patients.

## Tests

`backend-nestjs/test/notifications.test.mjs` (in `npm test`): settings
parsing; hospital time zone; quiet-hour maths; template defaults, approved
DLT text and id; STOP/START words incl. Tamil; SMS DLT gate and status
callback; scheduling (not yet due, 24 h, nearest-only, too close, opted out,
bad number, no duplicates on rerun, reschedule gets new reminders); quiet
hours (held to 08:00, skipped when too late); retries with backoff, max
attempts → failed, DLT refusal not retried, claimed rows not resent,
delivery receipts; voice reminder rows and calls; STOP updates preferences
and cancels queued reminders; inbound reply TwiML; masked numbers in the list.

The reminder SQL was run against the local database schema (dates and times
returned as text). Not tested: real SMS delivery (no DLT-approved sender).
