# Deployment Guide (Phases 8–10)

Covers production configuration, secrets, database migrations, Docker,
CI/CD, scale-out with Redis, monitoring and alerts, backup/recovery and
rollback.

## 1. Architecture in production

```
Callers ─► Twilio ─► HTTPS webhooks ─┐
                    WSS media stream ─┤
Staff browsers ─► HTTPS ──────────────┼─► Backend (NestJS, 1..n instances) ─► SQL Server (TLS)
                                      │        │   │
                                      │        │   └─► Azure OpenAI Realtime (WSS)
                                      │        └─► Redis (TLS, only for n > 1)
                                      └─ Application Insights (optional)
```

One Node process serves the API, the websockets and the admin app.

## 2. Production configuration

Set these in the hosting platform's secret store (Render dashboard,
Azure App Service settings / Key Vault references, Kubernetes secrets) —
never in the repository or the image.

| Variable | Required | Notes |
|---|---|---|
| `NODE_ENV=production` | yes | forces Twilio signature checks, secure cookies, HSTS, JSON logs |
| `AUTH_JWT_SECRET` | yes | 32+ random chars; the app refuses to start without it |
| `PUBLIC_BASE_URL` | yes | public `https://` URL Twilio calls; must match exactly for signatures |
| `PUBLIC_APP_URL` | yes | URL in reset and lab-report links (usually the same) |
| `MSSQL_*` / `MSSQL_CONN_STR` | yes | with `MSSQL_ENCRYPT=true` |
| `AZURE_OPENAI_ENDPOINT`, `_API_KEY`, `_DEPLOYMENT` | yes | realtime deployment |
| `TWILIO_ACCOUNT_SID`, `_AUTH_TOKEN`, `_CALLER_ID` | yes | |
| `TELEPHONY_EMERGENCY_NUMBER`, `TELEPHONY_FALLBACK_AGENT_NUMBER` | yes | 24×7 staffed numbers |
| `CORS_ALLOWED_ORIGINS` | only if the admin app is on another origin | |
| `REDIS_URL` | only for more than one instance | `rediss://` |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | recommended | |
| `TWILIO_SMS_FROM`, `SMS_REQUIRE_DLT=true`, `NOTIFY_DLT_TEMPLATE_*` | for SMS in India | |
| `HMS_PROVIDER=http`, `HMS_*` | for an external HMS | |

Full list with defaults: `backend-nestjs/.env.example`. Rotate
`AUTH_JWT_SECRET` (signs everyone out), Twilio and Azure keys at least yearly
and after any staff departure with access.

## 3. Database migrations

All migrations are additive and idempotent (safe to re-run). New code reads
the new columns, so **migrate before deploying the new code**. Old code keeps
working on the migrated schema (every new NOT NULL column has a default), which
is what makes rollback safe.

1. Take a backup (Azure SQL: confirm point-in-time restore is on and note the time; self-hosted: `BACKUP DATABASE … TO DISK …`).
2. Run against the production database from a machine with access:
   ```powershell
   cd backend-nestjs
   npm ci; npm run build
   # MSSQL_* for the production DB in this shell (not in a file)
   npm run db:migrate:upgrade     # 006 … 011
   ```
3. First deployment only: create the Super Admin (`npm run auth:create-admin`, see AUTHENTICATION_RBAC.md).
4. New empty database: `npm run db:migrate:all` (001 … 011 + flow engine seed).

| File | Adds |
|---|---|
| 006_auth_rbac | user lockout columns, role codes, refresh / reset tokens |
| 007_audit_data_protection | audit columns, retention policies, consent columns, `IsMasked` |
| 008_emergency_dtmf | emergency number, keypad menu, call fallback flags |
| 009_call_recording | recording mode, consent decision, `CallRecordings` |
| 010_lab_report_access | `OtpChallenges`, `ReportAccessLinks` |
| 011_notifications | `NotificationLog`, patient notification preferences |

## 4. Deploying

### Render (current setup)

`render.yaml` builds with `npm run build:all` and health-checks
`/api/health/ready`. Before the first deploy of this version set, in the
dashboard: `AUTH_JWT_SECRET`, `PUBLIC_APP_URL`, `TELEPHONY_EMERGENCY_NUMBER`,
`MSSQL_ENCRYPT=true` (once the DB accepts TLS), optionally
`APPLICATIONINSIGHTS_CONNECTION_STRING`. **The free plan is not suitable for
production** (spins down when idle → Twilio webhooks time out; ~0.1 CPU).

### Docker (any container host)

```bash
docker build -t cloud-ivr .
docker run --env-file prod.env -p 8010:8010 cloud-ivr
```

Multi-stage build (frontend, backend, slim runtime), runs as the non-root
`node` user, has a container `HEALTHCHECK` on `/api/health`, and contains no
secrets. The image was written for this repo but **has not been built on the
development machine** (Docker engine not running there); CI builds it.

### Behind a load balancer / proxy

- Terminate TLS at the proxy; forward `X-Forwarded-Proto` and `X-Forwarded-Host`.
- Enable WebSockets (`/telephony/media`, `/ws`, `/ws/agent-desk`) with an idle timeout ≥ 1 hour.
- Readiness probe: `GET /api/health/ready` (503 when SQL Server, or a configured Redis, is down). Liveness: `GET /api/health`.

## 5. Scaling out (Phase 8)

A single instance keeps working without Redis. With more than one instance,
set `REDIS_URL`:

| Concern | With Redis | Without Redis / Redis down |
|---|---|---|
| Agent desk live events | pub/sub to all instances; phone-transfer side effects run once, where the event happened | events reach only desks on the same instance |
| Escalation queue dispatch and accept-timeout sweep | distributed lock — one dispatcher at a time; the sweep also re-dispatches | may double-assign across instances |
| Login / OTP / report-page rate limits | shared counters | per instance (still enforced) |
| Websocket tickets | single use across instances | single use per instance |
| Daily retention, reminder sweep | one instance at a time | each instance runs them (reminder rows are still deduplicated by the unique key) |
| Booking / reminder duplicates | prevented by DB unique keys and idempotency keys regardless | same |

Not shared by design (and why that is fine):

- **Live call state** (realtime session, tool session, barge-in state) lives
  on the instance holding the Twilio media websocket for the whole call.
- **AI-failure / emergency flags** are written to `CallSessions` as well as
  memory, so the fallback webhook works on any instance.
- **Principal cache** (30 s) and **API response cache** stay per instance:
  revocation or changes may take up to 30 s to reach other instances.

Redis client: TLS via `rediss://`, auth via URL/`REDIS_PASSWORD`, reconnects
with backoff, commands time out after 1 s and are never queued while
disconnected — a Redis outage cannot stall a call. Only coordination data is
stored (keys `ivr:*`, all with TTLs); business records stay in SQL Server.

Capacity (bridge load test, see the readiness report): one Node process on
the development laptop (Intel i3-1215U, 8 logical CPUs, 8 GB) relayed 50
concurrent calls with p99 < 10 ms added latency using about a third of one
core; at 100 calls the test process saturated. Node uses one core per
process, so measure on the real host before committing to a number, and
confirm Azure OpenAI Realtime quota and Twilio concurrency limits separately.

## 6. Monitoring and alerts (Phase 9)

- **Application Insights**: set `APPLICATIONINSIGHTS_CONNECTION_STRING`.
  Requests, dependencies (SQL, HTTP), exceptions and console output are
  collected automatically (`src/instrument.ts` loads first). Role name
  `APP_ROLE_NAME` (default `cloud-ivr-backend`).
- **Custom telemetry** (also kept in-process; `GET /api/metrics`, `audit:read`):

  | Name | Kind |
  |---|---|
  | `calls.incoming`, `calls.active` (gauge), `calls.duration_s` | calls |
  | `calls.ai_fallback` (reason), `calls.emergency`, `calls.abandoned` | call outcomes |
  | `ai.connect_ms`, `ai.response_latency_ms` (caller stops → first audio), `ai.realtime_failure` (reason) | Azure Realtime |
  | `speech.transcription_failure` | speech |
  | `tool.duration_ms` (tool, ok), `tool.failure` (kind) | HMS / tools |
  | `booking.success`, `booking.not_booked` | bookings |
  | `escalation.created` (priority, skill group) | escalations |
  | `twilio.failure` (operation, status) | Twilio |
  | `errors` / exceptions (5xx only) | API |

- **Logs**: JSON lines in production (`LOG_FORMAT`), with `correlationId`
  (also returned as `X-Correlation-Id`), user id, and phone numbers masked.
- **Readiness** `GET /api/health/ready`: database, Redis (critical if
  configured), HMS, Azure config, Twilio config, emergency number, active calls.
- **Alerts**: `infra/monitoring/alerts.bicep` (scheduled query rules):
  emergency with no destination (Sev 0), AI Realtime failures, Twilio failures,
  5xx spikes, audit write failures, HMS failures. Deploy:
  `az deployment group create -g <rg> -f infra/monitoring/alerts.bicep -p appInsightsName=<ai> actionGroupId=<ag>`.
  Also add an Application Insights **availability test** on `/api/health/ready`.
  The Bicep file has not been deployed from here; review thresholds first.

## 7. CI/CD

`.github/workflows/ci.yml` on every push/PR to `main`:

1. backend: `npm ci` → `npm test` (build + 14 suites, no external services) → `npm audit` (high, reported);
2. frontend: `npm ci` → `tsc --noEmit` → `vite build`;
3. Docker image build.

Deployment stays with Render's auto-deploy (or your platform). Recommended
gate: protect `main`, require the CI checks, and run `db:migrate:upgrade`
before merging a release that adds a migration.

## 8. Backup and recovery

| Data | Where | Backup |
|---|---|---|
| Patients, appointments, users, audit, call log | SQL Server | Azure SQL automated backups with PITR (7–35 days) + long-term retention for audit; self-hosted: nightly full + log backups, tested restores |
| Call recordings | Twilio | per retention policy; not backed up elsewhere by design |
| Redis | coordination only | none needed (TTL data) |
| Configuration | hosting secret store | export/record outside the repo |

Recovery targets to agree with the hospital (suggested): RPO ≤ 15 min, RTO ≤ 1 h.
During an outage the Twilio "Primary handler fails" TwiML Bin
(EMERGENCY_FALLBACK.md) keeps callers reaching staff.

## 9. Rollback

1. Redeploy the previous release (Render: *Rollback* on the previous deploy; Docker: previous image tag).
2. Do **not** roll back migrations: they are additive and the previous code runs on the new schema.
3. If a migration itself must be undone (rare), restore the database to the point before it (section 8) — this loses data written since, so it needs approval.
4. After rollback, check `/api/health/ready`, place a test call, and confirm emergency routing.

## 10. Release checklist

- [ ] CI green
- [ ] Backup taken / PITR confirmed
- [ ] `npm run db:migrate:upgrade` on production
- [ ] Secrets set (section 2)
- [ ] Deploy; `/api/health/ready` = 200
- [ ] Sign in as admin; open Users, Audit Log
- [ ] Test call: greeting, booking flow, "talk to a person", key 0 → emergency phone rings
- [ ] Twilio "Primary handler fails" bin in place
- [ ] Alerts deployed and an alert test fired
