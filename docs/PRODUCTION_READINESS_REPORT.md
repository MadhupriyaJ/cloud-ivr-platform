# Production Readiness Report — Hospital AI IVR

Date: 2026-11-30. Scope: Phases 0–10 of the master development instruction.

**Assessment: the code is complete for every phase and tested; the system is
not ready to take real patient calls until the manual items in section 6
are done.** None of them are coding tasks: they are secrets, a 24×7
emergency number, Twilio/DLT/HMS provider setup, legal sign-off, and real
test calls.

## 1. Completed phases

| Phase | Result | Doc |
|---|---|---|
| 0 Audit | Baseline, gaps and risks recorded before any change | IVR_BASELINE_AUDIT.md |
| 1 Auth & RBAC | Login, rotating refresh tokens with reuse detection, lockout, rate limits, password reset, 6 roles × 38 permissions, every route guarded, websocket tickets, Twilio stream token | AUTHENTICATION_RBAC.md |
| 2 Audit & DPDP | Audit trail (who/what/when/outcome/correlation), masked transcripts and logs, retention + purge, patient erasure, consent metadata, DPDP checklist | AUDIT_AND_DATA_PROTECTION.md |
| 3 Emergency fallback | AI failure never silent; emergency goes straight to an emergency chain; timeouts, retries, tool-failure and long-call hand-over | EMERGENCY_FALLBACK.md |
| 4 DTMF | Keys during AI calls; keypad menu (menu-first or no AI) with speech fallback, retries, per-line config, English + Tamil | DTMF_CONFIGURATION.md |
| 5 Recording | Opt-in consent only, Twilio storage, authorised streamed playback, deletion, retention, audit | CALL_RECORDING.md |
| 6 HMS & lab security | Adapter layer (database + REST), auth/timeouts/retries/idempotency/error mapping; lab results only via OTP → expiring SMS link with DOB check | HMS_INTEGRATION.md |
| 7 Notifications | Reminder engine with dedupe, quiet hours, retries, delivery receipts, STOP/START, DLT gate, optional calls | OUTBOUND_NOTIFICATIONS.md |
| 8 Redis | Optional cross-instance coordination with graceful fallback | DEPLOYMENT_GUIDE.md §5 |
| 9 Monitoring | App Insights, custom metrics, JSON logs with correlation ids, readiness, alert rules | DEPLOYMENT_GUIDE.md §6 |
| 10 Testing & deployment | Security and reliability suites, bridge load test, Dockerfile, CI, deployment/rollback guide | this report, DEPLOYMENT_GUIDE.md |

Existing functionality was preserved: the 11 hospital tools keep their names
and contracts (`get_lab_reports` no longer returns result text — a deliberate
security fix; `escalate_to_human` gained an optional `emergency` flag), the
legacy flow engine and keyword IVR still work (now behind staff auth), and
all five original test suites still pass unchanged.

## 2. Test results

`cd backend-nestjs && npm test` — **14 of 14 suites pass** (build + run, no
external services needed):

| Suite | Covers |
|---|---|
| telephony, escalation-lifecycle, azure-realtime, multilingual, hospital-logic | original suites, unchanged and passing |
| auth | hashing, policy, JWT tamper/expiry/`alg:none`, role matrix, login/lockout/rate limit, refresh rotation + reuse, logout, reset, ws tickets, guard 401/403 |
| data-protection | masking, audit service and interceptor, IVR tool audit, transcript masking, retention, erasure guard |
| fallback-dtmf | TwiML, fallback chains, DTMF menu + speech, controller flows, **bridge against a fake Azure server**: emergency words, emergency tool flag, disconnect, connect timeout, unreachable + retry, not configured, invalid tools, keys during calls, forged streams |
| recording | consent parsing, consent-only recording, callbacks, playback/download audit, deletion, retention, call flow |
| hms-lab | HTTP adapter (auth, retries, timeouts, idempotency, errors, OAuth), no results over voice, OTP, link page (DOB, limits, expiry, XSS, CSP) |
| notifications | scheduling, dedupe, quiet hours, retries, receipts, DLT gate, STOP/START, voice reminders |
| cluster | cross-instance events without double side effects, shared limits/tickets, locks, no double dispatch, Redis down/absent |
| observability | counters, JSON logs + masking, readiness, 5xx reporting, call metrics from the bridge |
| security | **all 160 HTTP routes** checked: public ones justified (Twilio routes signature-checked), all others permission-checked; sensitive routes need specific permissions; raw SQL parameterised; injection strings; TwiML/HTML escaping; CSRF; no hash exposure; no-store; CORS; production hardening |

Frontend: `tsc --noEmit` passes, `vite build` passes. There is no frontend
test runner; the login → page → logout path was verified through the backend
API only.

Checked against the running backend and the local database: health and
readiness; 401 without token, 200 with; refresh needs the CSRF header;
`HttpOnly` cookie on `/api/auth`; agent-desk websocket refuses missing/forged
tickets; patient create/lookup audited with masked phone; retention SQL runs;
erasure anonymises; HMS health; fallback and emergency TwiML; reminder SQL
returns correct local dates/times. All six migrations (006–011) applied
twice to the local database (idempotent).

### Load test (`npm run test:load -- --calls N --seconds 15`)

Simulated calls through the real media bridge, 20 ms audio frames in real
time, local fake Azure echo server, all in one process on the development
laptop (Intel i3-1215U, 8 logical CPUs, 8 GB, Windows):

| Concurrent calls | Frames relayed | Added relay latency p50 / p95 / p99 | CPU (one core) |
|---|---|---|---|
| 25 | 100 % | 1.3 / 3.4 / 6.5 ms | 19 % |
| 50 | 100 % | 2.6 / 5.6 / 9.5 ms | 33 % |
| 100 | 100 % of generated, but only ~60 % of real-time frames could be generated | 7.6 / 54 / 165 ms | 60 % (test harness saturated) |

Conclusion: the bridge itself is not the bottleneck at 50 calls on one
process. **No concurrency figure is claimed for production**: it depends on
the host's CPU, the Azure OpenAI Realtime quota (concurrent sessions,
tokens/min) and Twilio limits, none of which were measured. Windows timer
resolution (~15 ms) inflates the event-loop numbers in this environment.

## 3. Security findings

Fixed (from the Phase 0 audit):

| # | Finding | Status |
|---|---|---|
| S1 | No authentication on any API | fixed — global guard, 160 routes audited by test |
| S2 | Staff websockets open | fixed — single-use tickets with permission check |
| S3 | Twilio media websocket trusted anyone | fixed — HMAC stream token bound to CallSid |
| S4 | Speech tokens public | fixed — `ivr_test:use` |
| S5 | Mock bank APIs always on | fixed — off in production, loopback or `flows:write` |
| S6 | CORS reflected every origin | fixed — allow-list |
| S7 | Lab results read aloud | fixed — never reach the voice model |
| S8 | Weak verification for reports | fixed — OTP to registered mobile + link + DOB |
| S9 | No audit trail | fixed |
| S10 | Unmasked transcripts | fixed (numbers spoken as words are a known gap) |
| S11 | DB password default in code | unchanged (dev default only); production must set `MSSQL_PASSWORD` |

Pre-existing defects found and fixed along the way:

- AI/Azure failure hung up on callers without a word (now fallback to people).
- `GET /api/hospital/appointments` cache key ignored the patient filters — one patient's result could be served for another patient's query.
- socket.io gateway handlers lacked `@ConnectedSocket` (the `client` argument was undefined).
- `/api/ivr-engine/errors?limit=abc` produced `TOP (NaN)` and a 500; now clamped 1–500.
- Twilio signature validation could be switched off in production (now forced on).

Dependencies: `npm audit fix` (within existing version ranges) cleared all
high-severity advisories in production dependencies (`@nestjs/core`,
`body-parser`, `@azure/msal-node`). **6 moderate** remain
(`@opentelemetry/instrumentation-http` via `applicationinsights`, and
`glob`/`minimatch` via `typeorm`); fixing them needs major-version changes —
track and update when the upstream packages release fixes.

Not done: penetration test by a third party; MFA for staff (not built — the
session design allows adding it); application-level field encryption (TDE
covers data at rest; see AUDIT_AND_DATA_PROTECTION.md).

## 4. Reliability

Tested: Azure unavailable / unreachable / timing out / dropping mid-call /
not configured; database failure while answering a call; Redis unavailable;
agent unavailable (queue + fallback chain); duplicate webhooks (call start,
recording status, reminder rows, consent); caller hanging up (no fallback
fired, active-call gauge released); concurrent dispatch on two instances.

Not tested with real providers: Twilio outage, a real Azure quota exhaustion,
real network partitions.

## 5. Deployment status

Nothing was deployed and no production database was touched. The local
development database (`ivr_platform_localtest`) has migrations 006–011
applied; a temporary smoke-test admin user created during testing was removed.
Artifacts ready: Dockerfile (not built locally — Docker engine not running on
the dev machine; CI builds it), `.github/workflows/ci.yml`, updated
`render.yaml` (readiness health check, new secrets declared),
`infra/monitoring/alerts.bicep` (not deployed).

## 6. Manual actions still required

Before any real patient call:

1. **Secrets in Render** (or your host): `AUTH_JWT_SECRET`, `PUBLIC_APP_URL`, `TELEPHONY_EMERGENCY_NUMBER`, confirm `PUBLIC_BASE_URL`. Without `AUTH_JWT_SECRET` the production build refuses to start (by design).
2. **Hosting plan**: move off Render free (idle spin-down breaks Twilio webhooks).
3. **Database**: back up, run `npm run db:migrate:upgrade` on production, set `MSSQL_ENCRYPT=true`, confirm TDE.
4. **First Super Admin**: `npm run auth:create-admin` (password typed in your own terminal), then create staff in Users & Roles.
5. **Emergency**: hospital names a 24×7 emergency number; configure per line; Twilio **"Primary handler fails"** TwiML Bin dialling that desk; optionally state 108/112 in `TELEPHONY_PROMPT_EMERGENCYADVICE_*`.
6. **Twilio console**: "Enforce HTTP Auth on Media URLs"; number's SMS webhook → `/api/notifications/sms/inbound`.
7. **India DLT**: register entity, header, and the four SMS templates; set the ids and `SMS_REQUIRE_DLT=true`; then decide on `REMINDERS_ENABLED`.
8. **Legal / hospital review**: DPDP checklist items, privacy notice and consent wording (English + Tamil), recording consent text, retention periods, data processing agreements with Twilio/Microsoft.
9. **HMS**: if the hospital's own HMS is to be used — its API (or an integration service) for the REST contract, credentials, sandbox.
10. **Monitoring**: Application Insights connection string; deploy alert rules and an action group; availability test on `/api/health/ready`.
11. **Capacity**: confirm Azure OpenAI Realtime quota and Twilio concurrency for the expected peak; run the load test on the real host.
12. **Real call tests per line**: greeting and booking (Tamil and English), "talk to a person", keypad 0/1/9, "chest pain" → emergency phone rings, recording consent, lab report OTP → link, a reminder to a test phone.
13. **Multi-instance only**: provision Redis (`rediss://`) and run one live test with two instances (agent desk events, single dispatch) — not tested here because no Redis was available.

## 7. Production readiness

| Area | Ready? |
|---|---|
| Code for all phases | Yes |
| Automated tests | Yes — 14/14 backend suites, frontend type check and build |
| Security controls | Yes in code; third-party pen test and MFA not done |
| Emergency safety | Yes in code; **blocked** on emergency number + Twilio failover bin + real call test |
| Compliance (DPDP, TRAI DLT, recording consent) | Technical controls yes; **blocked** on legal review and DLT registration |
| Integrations (HMS, SMS) | Interfaces yes; **blocked** on provider credentials/approvals |
| Operations (monitoring, CI, deploy, rollback) | Yes in repo; **blocked** on App Insights resource, hosting plan, alert deployment |
| Scale-out | Yes in code; live Redis test pending |

**Go-live recommendation: not yet.** Complete section 6 items 1–5 and 12 as
the minimum for a pilot on one line with supervised monitoring; items 6–11
before general availability.
