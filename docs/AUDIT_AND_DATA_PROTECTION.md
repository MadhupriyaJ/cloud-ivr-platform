# Audit Trail and Data Protection (Phase 2)

Technical controls for accountability and the Digital Personal Data
Protection Act, 2023 (DPDP). **These controls do not by themselves make the
hospital compliant**: notices, consent wording, retention periods, the data
processing agreement and breach procedures need legal and hospital review
(checklist below).

## Audit trail

Table `AuditLogs` (from 001, extended by `007_audit_data_protection.sql`).

| Field | Meaning |
|---|---|
| `ActorType` / `ActorId` / `ActorRole` | `user` (staff id + role), `caller` (masked caller number), `anonymous` (failed login: the email typed), `system`, `provider` |
| `ActionName` | e.g. `auth.login`, `patient.lookup`, `appointment.cancel`, `ivr_tool.verify_patient`, `api.forbidden` |
| `EntityType` / `EntityId` | resource and id; phone numbers in ids are masked (`phone:******3210`) |
| `Outcome` | `success`, `failure`, `denied` |
| `Category` | `auth`, `data_access`, `data_change`, `admin`, `security`, `call` |
| `CorrelationId` | same as the `X-Correlation-Id` response header (one per HTTP request) |
| `SourceIp`, `UserAgent`, `CreatedAt` | request source and time (UTC) |
| `PayloadJson` | small metadata, sanitised: secrets dropped, phones/emails masked, free text masked |

### What is recorded

| Area | Events |
|---|---|
| Staff sign-in | login success/failure (with reason), lockout, rate-limited attempts, logout, refresh-token reuse, password change/reset, reset requests |
| API security | every 401 (`api.unauthenticated`) and 403 (`api.forbidden`) with the route |
| Patient records | lookup, create/update, erasure request, erasure |
| Appointments | list (with filters), verify, create, reschedule, cancel |
| Bills, lab reports | every view, with the patient filter (masked) |
| Transcripts | conversation list and transcript view |
| Escalations | view, assign, accept, close |
| Call log | list |
| IVR callers | the voice assistant's patient tools: verify, register, book, cancel, reschedule, list appointments, SMS, lab reports, bills — actor is the masked caller number, `denied` when the caller was not verified |
| Administration | user create/update/unlock/reset link/sign-out, domain create/update/delete, phone number changes, retention changes and runs, audit log searches |
| Recordings | added in Phase 5 (playback, download, delete) |

Writes are asynchronous and never fail the request; a failed audit write is
logged at `error` level (alert on it once monitoring is on, Phase 9).

**Where:** `GET /api/audit-logs` (`audit:read`: Super Admin, Hospital Admin,
Supervisor), page **Administration → Audit Log**. Searching the log is itself
audited.

How to add one: put `@Audit({ action, resourceType, idFrom })` on a
controller method, or call `AuditService.record()` in a service.

## Masking

| Where | Rule |
|---|---|
| Stored transcripts (`ConversationMessages`) | Phone numbers and other runs of 6+ digits, emails and dates are masked before the row is written; `IsMasked = 1` marks those rows. `TRANSCRIPT_MASKING=false` turns it off (not recommended). The voice model is unaffected (it hears audio). |
| Escalation context for agents | built from stored, masked transcripts |
| Audit metadata and resource ids | `sanitizeMetadata`, `maskPhone` |
| Logs | caller numbers in inbound-call and SMS log lines are masked |
| Admin screens | patient lookups keep full details — they are role-restricted and every access is audited |

Known limit: numbers spoken as words ("nine eight seven…", or in Tamil) are
transcribed as words and are not caught by the pattern.

Helpers live in `backend-nestjs/src/common/masking.ts`.

## Encryption

| Layer | Control | Status |
|---|---|---|
| Browser ↔ backend | HTTPS (Render terminates TLS), HSTS in production | in place on Render |
| Twilio ↔ backend | HTTPS webhooks, `wss` media stream | requires `PUBLIC_BASE_URL` to be `https://` — the backend logs an error in production if it is not |
| Backend ↔ SQL Server | `MSSQL_ENCRYPT=true` | **must be set in production**; the backend logs an error at start-up when it is off |
| Data at rest | SQL Server Transparent Data Encryption (on by default in Azure SQL; enable on self-hosted SQL Server) | infrastructure task |
| Secrets | only hashes stored for passwords (scrypt), refresh tokens, reset tokens (SHA-256) | in place |
| Recordings | kept at Twilio, streamed through the backend only to authorised staff (Phase 5) | Phase 5 |

Application-level field encryption was not added: TDE covers the database
files and backups, and encrypting the phone column would break the lookups
the IVR needs.

## Retention

Table `DataRetentionPolicies`; page **Administration → Data Protection**
(`data_protection:manage`: Super Admin, Hospital Admin). A daily job (first
run 10 minutes after start; `DATA_RETENTION_ENABLED=false` to stop it) and
**Run retention now** apply them.

| Data type | Default (placeholder) | What happens |
|---|---|---|
| `transcripts` | 365 days | transcript lines deleted |
| `call_sessions` | 730 days | caller number reduced to its last 4 digits; the row stays for statistics |
| `audit_logs` | 2555 days (7 years), minimum 365 | rows deleted |
| `call_recordings` | 90 days | Phase 5 |
| `notification_log` | 365 days | Phase 7 |
| `otp_challenges`, `report_links` | 30 days | Phase 6 |

Empty = keep indefinitely. Every change and every run is audited.

## Patient erasure

1. A receptionist (`patients:write`) records the request: `POST /api/data-protection/patients/:id/erasure-request {reason}`.
2. A Hospital Admin erases: `POST /api/data-protection/patients/:id/erase {confirmPatientCode}` — the exact patient code must be typed.
3. In one transaction: name → "Erased patient", phone → `ERASED-…`, email, date of birth, address, gender, emergency contact cleared; the patient's IVR transcripts deleted; conversation and call-log numbers replaced with `erased`.
4. Appointment and billing rows stay (unnamed): the hospital may have a legal duty to keep clinical and financial records. That decision belongs to the hospital.

## Consent metadata

`Patients.ConsentRecordedAt`, `ConsentSource` (`ivr_call` / `front_desk`),
`PrivacyNoticeVersion` (`PRIVACY_NOTICE_VERSION`, default `v1`),
`ErasureRequestedAt`. Before `register_patient`, the assistant tells the
caller that the hospital stores their name and number to manage appointments
and asks for a yes (tool description). Call-recording consent is Phase 5.

## DPDP checklist for legal and hospital review

| # | Item | Technical support in this system | Owner / status |
|---|---|---|---|
| 1 | Privacy notice for callers (what, why, how long, rights, grievance contact), in English and Tamil | Version recorded per patient; assistant gives a short notice before registration | **Hospital/legal:** approve wording, publish full notice, set `PRIVACY_NOTICE_VERSION` |
| 2 | Lawful basis / consent for IVR registration and SMS | Consent time, source and notice version stored | **Legal:** confirm a spoken yes is sufficient or require SMS confirmation |
| 3 | Purpose limitation | IVR handles only configured hospital intents; no general medical advice | Hospital to confirm intents |
| 4 | Data minimisation | Transcripts masked; lab results no longer read aloud (Phase 6) | — |
| 5 | Retention periods | Configurable per data type, automated purge, audited | **Legal:** set periods (defaults are placeholders) |
| 6 | Right to access / correction | Staff can look up and correct patient records (audited) | Hospital: define the request process |
| 7 | Right to erasure | Erasure workflow with confirmation and audit | **Legal:** confirm which clinical/billing records must be kept |
| 8 | Grievance redressal | — | Hospital: name a grievance officer, publish contact |
| 9 | Security safeguards | RBAC, lockout, rate limits, audit, encryption in transit, hashed secrets | Infra: TDE, `MSSQL_ENCRYPT=true`, secret storage |
| 10 | Breach notification (Data Protection Board, affected people; CERT-In 6-hour reporting) | Audit trail and correlation ids support investigation | **Hospital:** incident response plan, contacts |
| 11 | Processors (Twilio, Microsoft Azure, SendGrid, hosting) | Data flows documented here and in the deployment guide | **Legal:** data processing agreements, cross-border transfer review |
| 12 | Children's data (patients under 18) | Not distinguished today | **Legal:** decide on verifiable parental consent for minors registered by phone |
| 13 | Call recording disclosure | Phase 5 | Legal: approve announcement |
| 14 | Staff access reviews | Users page, audit log, sign-out everywhere | Hospital: quarterly review |

## Tests

`backend-nestjs/test/data-protection.test.mjs` (in `npm test`): masking
rules (phones, Aadhaar-like numbers, dates, emails; booking references and
times untouched); metadata sanitising; audit actor/role/correlation id and
no raw phone or secret in the row; a failing audit store never throws;
interceptor success/failure and masked ids; IVR tool audit (caller actor,
`denied` when unverified, directory not audited); transcript masking on and
off; retention cut-offs, keep-forever, minimum for audit logs; erasure needs
the exact patient code.

Verified on the local database with the running backend: patient
create/lookup audited with masked phone and correlation id; retention run
executes the purge SQL; erasure request + erasure anonymised a test patient
(row removed afterwards).

## Remaining blockers

- Legal review of the checklist items marked **Legal/Hospital**.
- `MSSQL_ENCRYPT=true` and TDE on the production database.
- Apply `007_audit_data_protection.sql` before deploying this code (the transcript and patient entities read the new columns).
