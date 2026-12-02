# Authentication and RBAC (Phase 1)

Every API route and staff websocket now needs a signed-in staff user whose
role holds the route's permission. Callers on the phone are not affected.

## How a session works

| Piece | Detail |
|---|---|
| Login | `POST /api/auth/login {email, password}` → access token in the body, refresh token in an `httpOnly` cookie `ivr_rt` (`SameSite=Strict`, `Path=/api/auth`, `Secure` in production). |
| Access token | HS256 JWT, 15 min (`AUTH_ACCESS_TOKEN_TTL_SECONDS`). Sent as `Authorization: Bearer`. Kept in memory by the admin app, never in localStorage. Signed with a key derived from `AUTH_JWT_SECRET`. |
| Refresh | `POST /api/auth/refresh` with header `X-Requested-With: ivr-admin` (CSRF guard). Rotates the refresh token every time. Only SHA-256 hashes are stored (`RefreshTokens`). |
| Reuse detection | A refresh token that was already rotated comes back → the whole login ("family") is revoked and `auth.refresh_token_reuse` is audited. Two tabs refreshing within 10 s are tolerated. |
| Logout | `POST /api/auth/logout` revokes the family. Access tokens carry the family id, so they stop working within 30 s (principal cache). |
| Sessions | `GET /api/auth/sessions`, `DELETE /api/auth/sessions/:id` (own); admins: `POST /api/users/:id/revoke-sessions`. |
| Passwords | scrypt (N=2^15, r=8, p=3). Policy: 12–128 chars, three of four character classes, must not contain the email name. |
| Lockout | 5 wrong passwords → locked 15 min (`AUTH_MAX_FAILED_LOGINS`, `AUTH_LOCKOUT_MINUTES`). Admins can unlock. |
| Rate limits | Login: 20 per IP and 10 per email per 15 min. Forgot-password: 5 per IP per hour. In-process now; shared once Redis is configured (Phase 8). |
| Password reset | Self-service `POST /api/auth/password/forgot` (same answer whether or not the account exists; email via SendGrid when `MAIL_PROVIDER=sendgrid`). Admin-issued one-time link: `POST /api/users/:id/reset-link`. Links expire in 30 min, are single use, and end all sessions when used. |
| Websockets | Browsers cannot send headers on a websocket, so the page asks `POST /api/auth/ws-ticket {purpose}` for a 60-second single-use ticket and connects with `?ticket=`. `/ws` needs `ivr_test:use`; `/ws/agent-desk` needs `escalations:read`; socket.io `/ws/realtime` needs `ivr_test:use`. |

## Public endpoints (no staff token)

| Route | Protection instead |
|---|---|
| `GET /api/health`, `GET /api/analytics/health` | none (status only) |
| `POST /api/auth/login`, `refresh`, `logout`, `password/forgot`, `password/reset` | rate limits, CSRF header, single-use tokens |
| `/api/telephony/voice/*` (Twilio webhooks) | Twilio `X-Twilio-Signature` HMAC. Always on when `NODE_ENV=production`; `VALIDATE_TWILIO_SIGNATURE=false` only works outside production. |
| `/telephony/media` (Twilio media websocket) | HMAC "stream token" bound to the CallSid, issued by the signed incoming-call webhook. A stream without it is closed before any Azure session or DB row is created. |
| `/api/mock/*` (legacy flow engine) | Off in production unless `ENABLE_MOCK_APIS=true`; open to direct loopback calls from this process; otherwise `flows:write`. |

A route with no `@RequirePermissions` is open to Super Admins only, so a new
endpoint is closed until someone decides who may use it (a warning is logged).

## Roles

Every user except the super admin belongs to **one domain** (a hospital, a
bank, …) and only ever sees that domain. Industry permissions (patients for a
hospital, customers and cards for a bank) are granted only in a domain of that
industry. Full model: [DOMAINS_AND_RBAC.md](DOMAINS_AND_RBAC.md).

| Role | Domain | Can |
|---|---|---|
| Super Admin | none (all) | Everything in every domain: creates domains, phone numbers, other Super Admins, `system:manage`, global retention. |
| Hospital Admin | hospital | Everything in their hospital domain except platform settings; manages their domain's users (not Super Admins). |
| Bank Admin | bank | The same for their bank domain. |
| Supervisor | any | Dashboard, test console, transcripts, escalations (incl. assign/dispatch), agents, recordings (play), audit log; plus their industry's read/work permissions (appointments or bank service requests). |
| Call Center Agent | any | Dashboard, own presence, escalations (accept **as themselves**, close, requeue), transcripts; plus patients/appointments (hospital) or customers/service requests (bank). |
| Receptionist | hospital | Dashboard, patients, appointments, doctor directory (read), bills, lab report status, notifications (read). |
| Doctor | hospital | Dashboard, doctor directory, appointments (read). |
| Bank Officer | bank | Dashboard, transcripts, escalations, customers (read), service requests, card blocks. |

The matrix lives in `backend-nestjs/src/modules/auth/permissions.ts`; the
admin app shows it on **Administration → Users & Roles**. Extra rules in code:
an agent can only change their own availability and accept escalations as
themselves (their user must be linked to an `Agents` row); nobody can change
their own role, deactivate themselves, or remove the last active Super Admin.

## Frontend

- Template login wired to `/api/auth`; demo credentials, social buttons and self sign-up removed.
- All IVR routes sit behind `RequireAuth`; each page also checks its permission, and the sidebar/header show only what the role can open.
- `authFetch` adds the token, refreshes once on 401, and sends the user to `/auth/login?next=…` when the session is gone.
- New pages: **Users & Roles** (`/ivr/users`) and **My Account** (`/account`: change password, active sign-ins). A user created with a temporary password must change it first.

## Database

`database/mssql/006_auth_rbac.sql` (additive, idempotent): lockout and login
columns on `Users`, `RoleCode` on `Roles` plus the six roles, `RefreshTokens`,
`PasswordResetTokens`. `007_audit_data_protection.sql` adds the audit columns
used for login history (see AUDIT_AND_DATA_PROTECTION.md).

```powershell
cd backend-nestjs
npm run db:migrate:security     # 006 + 007
```

## First Super Admin (manual step)

Run in your own terminal; the password never goes into a file or a chat:

```powershell
cd backend-nestjs
npm run build
$env:ADMIN_EMAIL = "you@hospital.in"; $env:ADMIN_NAME = "Your Name"
$env:ADMIN_PASSWORD = Read-Host -AsSecureString | ConvertFrom-SecureString -AsPlainText
npm run auth:create-admin
Remove-Item Env:ADMIN_PASSWORD
```

`--reset-password` resets an existing Super Admin's password. Then sign in and
add everyone else from **Users & Roles** (they get a one-time setup link).

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `AUTH_JWT_SECRET` | random per process (dev) | **Required in production**, 32+ chars. Changing it signs everyone out. |
| `PUBLIC_APP_URL` | `PUBLIC_BASE_URL` | Base of reset links. Required in production (Host header is not trusted). |
| `CORS_ALLOWED_ORIGINS` | none | Exact origins. Localhost is allowed outside production. |
| `MAIL_PROVIDER`, `SENDGRID_API_KEY`, `MAIL_FROM` | unset | Self-service reset email. |
| `AUTH_*` | see `.env.example` | Token lifetimes, lockout. |

Also added: security headers on every response (`nosniff`, `X-Frame-Options:
DENY`, `Referrer-Policy`, HSTS in production, `Cache-Control: no-store` on
`/api`), and CORS no longer reflects every origin.

## Tests

`backend-nestjs/test/auth.test.mjs` (in `npm test`): password hashing and
policy; token sign/verify/expiry/tampering/`alg:none`; role matrix; valid and
invalid login (same message); lockout; IP rate limit; inactive account;
refresh rotation and reuse detection; expired and revoked refresh tokens;
logout; expired access token; password reset (single use, ends sessions);
websocket tickets (single use, purpose, permission); guard: public route,
missing/garbage token (401), cross-role denial (403), undeclared route.

Also verified against the running backend and the local database: health
200; patient endpoints 401 without a token; login 401/200; `/api/users` 200
for Super Admin; refresh 403 without the CSRF header and 200 with it;
refresh cookie `HttpOnly`, path `/api/auth`; agent-desk websocket 401 without
or with a forged ticket.

Not automated: the frontend has no test runner, so route protection in the
browser was checked by type-check and production build only. Click through
login → page → logout once after deploying.

## Remaining blockers

- Set `AUTH_JWT_SECRET` and `PUBLIC_APP_URL` in the Render dashboard before the next deploy (`render.yaml` sets `NODE_ENV=production`, so the app will not start without the secret).
- Run `npm run db:migrate:security` on each database, then create the first Super Admin.
- Email provider for self-service reset is optional; without it admins issue reset links.
- Scripts or tools that called the API directly need a token (`ivr-conversation-test.mjs` reads `IVR_ACCESS_TOKEN`).
