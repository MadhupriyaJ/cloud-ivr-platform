# HMS Integration and Lab Report Security (Phase 6)

## Adapter layer

The voice assistant's hospital tools no longer talk to the database
directly; every patient, doctor, slot, appointment, report and bill goes
through one interface, `HmsAdapter`
(`backend-nestjs/src/modules/hospital/hms/hms.types.ts`).

| `HMS_PROVIDER` | Adapter | Use |
|---|---|---|
| `database` (default) | `DatabaseHmsAdapter` — wraps the existing `HospitalService` | the platform's own hospital tables; behaviour unchanged |
| `http` | `HttpHmsAdapter` | a hospital's HMS (directly, or through a small integration service) speaking the REST contract below |

**Each hospital (domain) has its own connection:** set it under
**Settings → Integrations** (super admin): base URL, authentication, keys
(stored encrypted), then **Test connection**. The `HMS_*` settings in `.env`
are the default for hospitals without their own connection; without either,
a hospital uses the built-in database, limited to its own doctors, patients
and appointments. See [DOMAINS_AND_RBAC.md](DOMAINS_AND_RBAC.md).

A misconfigured `http` provider logs an error at start-up and falls back to
the database adapter, so calls keep working. Health:
`GET /api/integrations/hms/health` (`ivr_config:read`) →
`{ provider, ok, latencyMs, detail }`.

### What the HTTP adapter does

| Concern | Behaviour |
|---|---|
| Auth | `HMS_AUTH_TYPE=api_key` (header `HMS_API_KEY_HEADER`, default `X-Api-Key`), `bearer` (`HMS_BEARER_TOKEN`), or `oauth2` client credentials (`HMS_TOKEN_URL`, `HMS_CLIENT_ID`, `HMS_CLIENT_SECRET`, `HMS_SCOPE`; token cached until 30 s before expiry, dropped on 401/403) |
| Transport | `https://` only (localhost allowed for development) |
| Timeouts | `HMS_TIMEOUT_MS` (8 s) per request |
| Retries | `HMS_RETRIES` (2) with 0.3 s / 0.9 s backoff, only for network errors, timeouts, 429 and 5xx. Never for 4xx. |
| Idempotency | every write sends `Idempotency-Key`; bookings use a key derived from call + patient + doctor + date + time, so a retry or a repeated model call cannot double-book. The database adapter keeps the same guarantee for 10 minutes in memory. |
| Request validation | dates `YYYY-MM-DD`, times `HH:MM`, 10-digit phone, name present — checked before sending |
| Response validation | required fields checked; anything else → `bad_response` |
| Error mapping | 401/403 → `auth`; 404 → `not_found` (patient lookups return "not registered"); 409 → `conflict` ("slot just taken, offer others"); 400/422 → `invalid_request`; 429/5xx/timeouts → `unavailable` ("apologise and offer a staff member", counts toward the Phase 3 three-strikes hand-over) |

### REST contract for an external HMS

All JSON. Dates `YYYY-MM-DD`, times `HH:MM` (24 h, hospital local time).

| Method | Path | Response |
|---|---|---|
| GET | `/patients?phone={10 digits}` | `[{ id, code, fullName, phone, dateOfBirth? }]` |
| GET | `/patients/{id}` | `{ id, code, fullName, phone, dateOfBirth? }` (404 if unknown) |
| POST | `/patients` `{ fullName, phone, dateOfBirth?, consent? }` + `Idempotency-Key` | patient |
| GET | `/doctors` | `[{ id, name, department, departmentId?, specialization?, consultationFee? }]` |
| GET | `/doctors/{id}/slots?days=14` | `[{ date, startTime, available }]` |
| GET | `/patients/{id}/appointments?upcoming=true` | `[{ id, code, doctorId, doctorName, department, date, time, status }]` |
| POST | `/appointments` `{ patientId, doctorId, date, time, reason?, channel: "ivr", externalReference? }` + `Idempotency-Key` | appointment; **409** if the slot is taken |
| GET | `/appointments/{id}` | appointment |
| POST | `/appointments/{id}/cancel` + `Idempotency-Key` | 200/204 |
| POST | `/appointments/{id}/reschedule` `{ date, time }` + `Idempotency-Key` | appointment; 409 if taken |
| GET | `/patients/{code}/lab-reports` | `[{ id?, testName, status, reportDate?, resultSummary? }]` |
| GET | `/patients/{code}/bills` | `[{ invoiceNumber, total, paid, status, dueDate? }]` |
| GET | `/health` | 200 when the HMS can serve requests |

The same `Idempotency-Key` must return the original result.

## Lab report security

**Lab results are never read over the phone.**

1. `get_lab_reports` returns only test name, status, `report_ready` and date —
   the result text never reaches the voice model (verified by test).
2. If a report is ready and SMS is configured, the assistant offers a secure link:
   - `request_report_otp` — patient must already be verified (`verify_patient`);
     a 6-digit code is texted to the **registered** mobile (not a number the
     caller says). Limits: one per 30 s, 3 per hour per patient
     (`REPORT_OTP_PER_HOUR`), valid 5 min (`REPORT_OTP_TTL_MINUTES`).
     Only an HMAC of the code (server key) is stored.
   - `verify_report_otp {code}` — 3 attempts (`REPORT_OTP_MAX_ATTEMPTS`); a
     code works once. On success a link is texted to the registered mobile.
3. The link (`/api/reports/view/{token}`, 256-bit random token, only its
   SHA-256 stored) is valid 24 h (`REPORT_LINK_TTL_HOURS`) for 3 views
   (`REPORT_LINK_MAX_VIEWS`). The page asks for the **date of birth** when one
   is on file; 5 wrong answers lock the link. Results are shown only for
   finished reports. The page is server-rendered with a strict CSP (no
   scripts), `no-store`, `noindex`, and rate-limited per IP.
4. Every code request, failed code, link sent, page view, wrong DOB and
   refused link is audited.

Without SMS the OTP tools are not offered and the assistant tells callers to
collect reports at the hospital or offers a staff member.

Retention: `otp_challenges` and `report_links` (30 days, Data Protection
page) are purged daily.

Database: `database/mssql/010_lab_report_access.sql`.

## Manual steps (blockers)

1. **Hospital HMS**: obtain the HMS API (or build the integration service) for
   the contract above, credentials, and a sandbox. Set `HMS_PROVIDER=http` and
   the `HMS_*` variables; check `/api/integrations/hms/health`.
2. **SMS with DLT approval** for the OTP and report-link messages (Phase 7):
   the two message texts must be registered as templates.
3. `PUBLIC_APP_URL` must be the public https URL of this backend (used in the link).
4. Hospital to confirm that SMS link + date of birth is an acceptable second factor for reports.

## Tests

`backend-nestjs/test/hms-lab.test.mjs` (in `npm test`): HTTP adapter —
API-key header, mapping, retries on 5xx and timeouts, no retry on 401/409,
malformed responses rejected, write retries keep the same idempotency key,
input validated before sending, OAuth token cached, health with bad config,
404 → null; database adapter — one booking per key; voice — unverified
caller gets nothing, results never in the tool output, OTP tools hidden
without SMS, instructions forbid reading results; OTP — registered mobile,
hashed, 30 s limit, attempts, single use, spoken digits with spaces; page —
DOB asked, wrong DOB counted, results only for finished reports, view limit,
expiry, HTML escaping, CSP, audit.

The existing hospital tool tests still pass through the database adapter.
Not tested: a real external HMS (none available).
