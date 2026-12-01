# Hospital AI IVR — Baseline Audit (Phase 0)

Audit date: 2026-11-30. Branch `main` at `efc32238` plus uncommitted work in
19 files (realtime, telephony bridge, hospital tools, tests, IVR pages).
No code was changed for this audit.

## 1. How the system is built

| Layer | What is there |
|---|---|
| Backend | NestJS 11, TypeORM 0.3 on SQL Server (`mssql` 11), `ws` 8, socket.io gateway. One process serves the API (`/api/*`), three raw websockets and the built React app. |
| Voice | Azure OpenAI Realtime, GA protocol (`/openai/v1/realtime?model=`). Speech-to-speech, `semantic_vad`, barge-in with `conversation.item.truncate`, `whisper-1` transcripts. |
| Telephony | Twilio through its REST API and TwiML written by hand (no SDK). Inbound webhook → `<Connect><Stream>` → `/telephony/media` websocket → Azure Realtime (G.711 μ-law both ways). |
| Frontend | React 18 + Vite + Metronic Tailwind template. IVR pages under `/ivr/*` and `/domains`. Template JWT login pages exist under `/auth/*` but call the Keenthemes demo API, not this backend. |
| Database | SQL Server. Schema from `database/mssql/001…005` and `backend-nestjs/sql/ddl-ivr-engine.sql`, run by `scripts/migrate.mjs`. `synchronize: false`. |
| Deploy | `render.yaml` (Render free plan, Singapore). No Dockerfile, no CI. |

## 2. Existing functionality (checked in the source)

| Area | Status | Where |
|---|---|---|
| Twilio inbound call | Works | `telephony.controller.ts` `voice/incoming` |
| Twilio signature check on webhooks | Works (HMAC-SHA1, on by default) | `twilio.service.ts`, `assertTwilioSignature` |
| Transfer with TwiML `<Dial>` (PSTN + SIP) | Works | `voice/transfer/:id`, `twiml.ts` |
| Human fallback number | Works (agent direct dial → per-number → `TELEPHONY_FALLBACK_AGENT_NUMBER`) | `TelephonyService.resolveTransferTarget` |
| Call log | Works (`CallSessions`) | `TelephonyService` |
| Azure Realtime session, barge-in, VAD, noise reduction | Works | `azure-realtime.ts`, bridges |
| Tamil / English / Tanglish policy | Works | `language-policy.ts` |
| 11 hospital tools | Work | `hospital-tools.service.ts` (`find_doctors`, `get_available_slots`, `verify_patient`, `register_patient`, `book_appointment`, `send_appointment_sms`, `list_my_appointments`, `cancel_appointment`, `reschedule_appointment`, `get_lab_reports`, `get_bills`) plus `escalate_to_human` |
| Emergency detection | Works (regex in English, Tamil script, Tanglish, Hindi → `skillGroup: emergency`, `urgent`) | `escalation-detector.service.ts` |
| Escalation lifecycle | Works (create → assign/queue → accept → close, requeue, accept timeout sweep, abandon) | `escalations.service.ts` |
| Booking SMS | Works when Twilio SMS is configured | `notifications/sms.service.ts` |
| Conversations, analytics, IVR flow engine, admin pages, escalation console | Present | respective modules and `/ivr/*` pages |

Baseline tests: `npm test` in `backend-nestjs` — **all 5 suites pass**
(telephony, escalation lifecycle, Azure realtime, multilingual, hospital logic).
Frontend `tsc --noEmit` — **passes**. The frontend has no test runner.

## 3. Verified gaps

### Security (critical first)

| # | Finding | Severity |
|---|---|---|
| S1 | **No authentication on any API or websocket.** Every route under `/api` is open: patient lookup, appointments, billing, lab reports, transcripts, escalations, user-facing config, `POST /api/hospital/bootstrap`, doctor import, `POST /api/cache/clear`. `Users`/`Roles` tables exist but are empty and unused. | Critical |
| S2 | `/ws` (browser IVR) and `/ws/agent-desk` accept anyone; the agent desk streams escalation context (transcripts, caller numbers). | Critical |
| S3 | `/telephony/media` websocket accepts any client; a caller who knows the URL can open Azure sessions at our cost and pose as any `from` number (custom parameters are trusted). | High |
| S4 | `GET /api/speech/token` hands out Azure Speech tokens to anyone. | High |
| S5 | `/api/mock/*` (mock bank fund transfer, card block, etc.) is mounted in every environment. | Medium |
| S6 | CORS `origin: true, credentials: true` reflects any origin. | Medium |
| S7 | `get_lab_reports` returns `resultSummary` to the voice model, which reads lab results aloud after name/phone verification only. | High |
| S8 | `verify_patient` accepts the caller ID plus one matching name word; no OTP. Acceptable for bookings, not for reports. | Medium |
| S9 | No audit trail of who read or changed patient data. `AuditLogs` table exists, unused. | High |
| S10 | Transcripts are stored unmasked (phone numbers, dates of birth spoken by callers). | Medium |
| S11 | Database password has an in-code default (`YourStrongPassword123`). | Low |

### Reliability / emergency

| # | Finding |
|---|---|
| R1 | **AI failure drops the call silently.** When the Azure socket fails or closes, the bridge closes the Twilio stream; the TwiML has nothing after `<Connect>`, so Twilio hangs up. An emergency caller is disconnected without a word. |
| R2 | An emergency is routed like any escalation: it waits for an `emergency` agent to be *assigned*. If no agent is free and no fallback number exists, the caller stays with the AI. There is no dedicated emergency destination. |
| R3 | No timeout on the Azure connection; a hanging handshake leaves the caller in silence. |
| R4 | If the `<Dial>` to a human fails, the caller hears a message and is hung up — even for emergencies. |
| R5 | Twilio webhooks are not idempotent beyond `startCall` (status callbacks may arrive twice). |

### Missing features

| Area | Gap |
|---|---|
| DTMF | None. No `<Gather>`, and the bridge ignores Twilio `dtmf` stream events. |
| Recording | None. Only a per-number spoken announcement field exists. No consent tracking, storage, playback, retention. |
| HMS | Tools call the local database through `HospitalService` directly. No adapter interface, no external HMS client. |
| Lab report delivery | No OTP, no secure link. |
| Notifications | Only an SMS after booking. No reminders, delivery tracking, opt-out, DLT template handling. |
| Scale-out | All live state is in process memory: realtime sessions, tool sessions, agent-desk event bus, cache, escalation dispatch timer. Two instances would double-dispatch and agents on one instance would miss events from the other. |
| Observability | `console`/Nest logger only. No correlation IDs, metrics, tracing, alerting. Health check at `/api/analytics/health` and `/api/health` (no dependency checks). |
| Deployment | No Dockerfile, no CI, no rollback or backup procedure. |

## 4. Database changes required (all additive)

| Migration | Change |
|---|---|
| `006_auth_rbac.sql` | Add columns to `Users` (lockout, last login, agent link); seed `Roles`; new `RefreshTokens`, `PasswordResetTokens`. |
| `007_audit_data_protection.sql` | Add columns to `AuditLogs` (role, outcome, correlation id, source); retention settings table. |
| `008_emergency_dtmf.sql` | `PhoneNumbers`: emergency number, backup number, DTMF menu, recording mode. `CallSessions`: fallback/emergency flags. |
| `009_recording.sql` | `CallRecordings`; consent columns on `CallSessions`. |
| `010_lab_otp_links.sql` | `OtpChallenges`, `ReportAccessLinks`. |
| `011_notifications.sql` | `NotificationLog`; patient notification preferences. |

No existing column is dropped, renamed or retyped.

## 5. API changes required

- New: `/api/auth/*` (login, refresh, logout, me, password reset, ws ticket), `/api/users/*`, `/api/audit-logs`, `/api/recordings/*`, `/api/notifications/*`, `/api/reports/view/:token` (public, token-gated), Twilio callbacks for fallback, menu, recording status, SMS status.
- Changed: every existing route requires a staff token and a permission, except health checks and Twilio webhooks (signature-checked).
- Tool contract: `get_lab_reports` keeps its name but no longer returns result contents; new tools for OTP and secure link. `escalate_to_human` gains an optional `emergency` flag.

## 6. Frontend changes required

- Wire the template login to `/api/auth`, keep the access token in memory, refresh through an httpOnly cookie.
- Guard all `/ivr/*` and `/domains/*` routes; hide menu items the role cannot use.
- Send the token on every `fetch` and get a one-time ticket for websockets.
- New pages: Users & roles, Audit log, Recordings.

## 7. External dependencies and decisions needed

| Item | Needed for |
|---|---|
| Twilio account, number, auth token | Calls, SMS, recording |
| Emergency destination number and backup support number | Phase 3 (business decision) |
| SMTP or email API | Self-service password reset email (admin-issued reset works without it) |
| India DLT entity id + approved templates | SMS to Indian numbers |
| Hospital HMS API spec and credentials | External HMS adapter |
| Redis instance | Multi-instance deployment |
| Application Insights connection string | Monitoring |
| Legal review | DPDP consent text, retention periods, recording disclosure |

## 8. Test coverage

Covered: TwiML builders, signature check, number normalisation, escalation
detector and lifecycle (with fakes), Azure protocol helpers, language policy,
hospital tool logic. Not covered: controllers, websockets end to end,
anything about authentication, fallback, DTMF, recording.

## 9. Risks

- Turning on authentication breaks any script or bookmark that calls the API directly — the browser studio and agent desk must be updated in the same change.
- Signature checking depends on `PUBLIC_BASE_URL` matching the URL Twilio calls; behind a proxy a mismatch rejects every call.
- The fallback `<Redirect>` after `<Connect>` changes what happens when the stream ends; it must not fire after a normal hang-up (it doesn't: Twilio stops executing TwiML once the caller is gone).
- Local dev database (`ivr_platform` on the developer machine) holds sample data only; migrations are additive and idempotent.
