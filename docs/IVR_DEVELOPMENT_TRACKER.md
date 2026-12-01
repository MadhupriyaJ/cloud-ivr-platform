# Hospital AI IVR — Development Tracker

Status values: `not started`, `in progress`, `done`, `done (blocked items)`.
"Blocked" means the code is in place but a credential, provider setup or
business decision outside the codebase is still needed.

| Phase | Scope | Status | Doc |
|---|---|---|---|
| 0 | Baseline audit | done | [IVR_BASELINE_AUDIT.md](IVR_BASELINE_AUDIT.md) |
| 1 | Authentication and RBAC | done (blocked items) | [AUTHENTICATION_RBAC.md](AUTHENTICATION_RBAC.md) |
| 2 | Audit logs and DPDP data protection | done (blocked items) | [AUDIT_AND_DATA_PROTECTION.md](AUDIT_AND_DATA_PROTECTION.md) |
| 3 | AI failure and emergency fallback | done (blocked items) | [EMERGENCY_FALLBACK.md](EMERGENCY_FALLBACK.md) |
| 4 | DTMF backup | done (blocked items) | [DTMF_CONFIGURATION.md](DTMF_CONFIGURATION.md) |
| 5 | Call recording and consent | done (blocked items) | [CALL_RECORDING.md](CALL_RECORDING.md) |
| 6 | HMS integration and lab report security | done (blocked items) | [HMS_INTEGRATION.md](HMS_INTEGRATION.md) |
| 7 | Outbound notifications | done (blocked items) | [OUTBOUND_NOTIFICATIONS.md](OUTBOUND_NOTIFICATIONS.md) |
| 8 | Redis and scalability | done (blocked items) | [DEPLOYMENT_GUIDE.md](DEPLOYMENT_GUIDE.md) |
| 9 | Monitoring and observability | done (blocked items) | [DEPLOYMENT_GUIDE.md](DEPLOYMENT_GUIDE.md) |
| 10 | Production testing and deployment | done (blocked items) | [PRODUCTION_READINESS_REPORT.md](PRODUCTION_READINESS_REPORT.md) |

## Baseline (Phase 0)

- Backend `npm test`: 5/5 suites pass.
- Frontend `tsc --noEmit`: pass.

## Current

- Backend `npm test`: 14/14 suites pass.
- Frontend `tsc --noEmit` and `vite build`: pass.

## Log

- 2026-11-30 — Phase 0 audit written. No code changed.
- 2026-11-30 — Phase 1 done. Backend: auth module (login, refresh rotation with reuse detection, logout, lockout, rate limits, password reset, ws tickets), global guard with per-route permissions on every controller, Twilio media stream token, mock API guard, CORS + security headers. Frontend: real login, in-memory token + refresh cookie, protected routes, permission-filtered menu, Users & Roles and My Account pages. Migrations 006/007 applied to the local dev DB (twice, idempotent). `npm test` 6/6 suites pass; frontend `tsc` and `vite build` pass. Blockers: AUTH_JWT_SECRET/PUBLIC_APP_URL in Render, run migrations, create first Super Admin.
- 2026-11-30 — Phase 2 done. Audit interceptor + `@Audit` on patient, appointment, billing, lab, transcript, escalation, call-log and admin routes; IVR tool calls audited with masked caller; transcripts masked before storage; masked logs; retention policies with daily purge; patient erasure workflow; consent metadata; Audit Log and Data Protection pages. Fixed: appointments list cache key ignored patient filters. `npm test` 7/7 suites; verified on local DB. Blockers: legal review, MSSQL_ENCRYPT/TDE in production.
- 2026-11-30 — Phases 3 and 4 done. Fallback `<Redirect>` after every AI stream; bridge hands off on Azure timeout/auth/unreachable/disconnect/session failure (one retry for recoverable errors), emergencies (words, model flag, key 0) go straight to an emergency chain that never ends in silence; emergency calls are not pulled by agent assignment; repeated tool failures and long calls go to a person. Keypad: keys during AI calls via stream `dtmf` events; `<Gather>` menu (menu_first or no AI) with speech fallback, retries, invalid-key handling, per-line JSON config, English + Tamil prompts. Migration 008 applied locally. `npm test` 8/8 suites; frontend tsc pass. Blockers: emergency number decision, Twilio Primary-handler-fails TwiML Bin, real test calls.
- 2026-11-30 — Phase 5 done. Per-line recording mode (off / consent_required); consent question (English + Tamil) before the assistant, recording only after an explicit 1/yes, 0 still emergency; consent stored and audited; Twilio recording via REST with status callback (idempotent; unconsented recordings deleted); playback/download streamed through the backend with permissions and audit; delete at Twilio first; retention purge. Recordings page. Migration 009 applied locally. Tests 9/9 suites. Blockers: legal wording, Twilio 'Enforce HTTP Auth on Media URLs', real test call.
- 2026-11-30 — Phase 6 done. HmsAdapter interface; database adapter (unchanged behaviour + booking idempotency) and HTTP adapter (api key / bearer / OAuth2, timeouts, retries, idempotency keys, request/response validation, error mapping, health endpoint). Lab results removed from the voice channel; OTP to registered mobile → expiring, view-limited SMS link with DOB check; strict-CSP report page; all audited; purgers for OTPs and links. Migration 010 applied locally. Tests 10/10 suites. Blockers: hospital HMS API + credentials, DLT templates.
- 2026-11-30 — Phase 7 done. NotificationLog with unique dedupe keys; reminder sweep (offsets, nearest-only, quiet hours, hospital time zone), claim-before-send, retries with backoff, Twilio delivery receipts, STOP/START opt-out (English/Tamil), staff preferences API, optional reminder calls (no personal data on voicemail), per-type DLT template gate. Reminders page. Migration 011 applied locally; reminder SQL checked on local schema. Tests 11/11 suites. Blockers: DLT registration, Twilio inbound SMS webhook, enabling decision.
- 2026-11-30 — Phase 8 done. Optional Redis (TLS/auth, reconnect, 1 s timeouts, no offline queue): shared rate limits, single-use tickets, agent-desk pub/sub without duplicate side effects, distributed locks for dispatch/sweep/retention/reminders; graceful fallback when absent or down. No live Redis available for testing (Docker engine not running) — coordination tested with in-memory stand-ins and an unreachable Redis.
- 2026-11-30 — Phase 9 done. Application Insights (optional, loaded first), in-process metrics (/api/metrics), JSON logs with correlation/call ids and phone masking, 5xx exception reporting, readiness endpoint, alert rules (Bicep, not deployed).
- 2026-11-30 — Phase 10 done. Security suite (160-route protection audit, SQL/XSS/CSRF/exposure/hardening), bridge load test (25/50 calls clean, 100 saturates the single test process), Dockerfile, CI workflow, deployment guide, readiness report. Fixed TOP(NaN) in ivr-engine errors; `npm audit fix` cleared all high advisories. Final: 14/14 backend suites, frontend tsc + build pass.

- 2026-11-30 — Booking integrity. Phones validated (Indian mobile: 10 digits, 6–9) and stored as +91XXXXXXXXXX; one patient per mobile; IVR reads numbers back and re-asks when invalid. Booking serialised per person with `sp_getapplock` (live test: 5 parallel requests → 1 booked, 4 × 409) plus unique index `UX_Appointments_ActiveSlot` (012). Root cause of old duplicates fixed: TypeORM stored TIME values with the current milliseconds. Confirmation SMS with reference for IVR and staff bookings, at most once per appointment, tracked in NotificationLog. Doctor import matches names ignoring titles/dots/initial order; `GET /api/hospital/doctors/duplicates` and `PUT /api/hospital/doctors/:id/active`. `scripts/data-cleanup.mjs` reports (and with --apply fixes) old duplicates and phone formats. 15/15 suites.

## Final status

All phases are code-complete with tests. Go-live is blocked on the manual items in PRODUCTION_READINESS_REPORT.md §6.

## Open issues

- **Speech recognition / language drift — fixed in code 2026-11-30, needs a real test.** Cause: instructions told the model to follow the language of every turn, the greeting spoke a Tamil sentence, and `gpt-4o-mini-transcribe` writes Indian English in Tamil script ("யஸ் ப்ளீஸ்"), which was read as Tamil and pinned Tamil replies. Fix: per-call `CallLanguageState` — English by default; Tamil only on real Tamil words (Tamil-script transliterations of English words do not count; romanised Tanglish does); back to English on a clear English sentence or two short English turns; changes pushed to the model with `session.update`; greeting English-only; model told to ask the caller to repeat instead of guessing. Tests: multilingual + bridge.
