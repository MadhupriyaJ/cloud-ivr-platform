# Cloud IVR Platform

AI voice IVR platform: callers talk (phone via Twilio, or browser) to an Azure
OpenAI Realtime model configured per business domain (a hospital, a bank, …).
Each domain gets the voice tools of its industry (hospital: appointments;
bank: balances, cards, service requests), its own staff, and sees only its own
data; the super admin runs every domain. Calls the AI cannot handle are
escalated to human agents of that domain.

| Folder | What |
|---|---|
| `backend-nestjs/` | NestJS API + websockets (the only backend; deployed by `render.yaml`) |
| `typescript/vite/` | React admin UI (Metronic template); `/ivr/*` and `/domains` pages |
| `database/mssql/`, `backend-nestjs/sql/` | SQL Server schema and seed data |
| `docs/` | Architecture, telephony and escalation guides |

## Run locally

```powershell
cd backend-nestjs
copy .env.example .env      # fill in MSSQL_* and AZURE_OPENAI_*
npm install
npm run db:migrate:all      # empty database → full schema + hospital/banking seed
npm run dev                 # backend :8010 + frontend :5173
```

Open `http://localhost:5173`. Health check: `http://localhost:8010/api/health`.

The admin app needs a staff login. On an existing database, apply the newer
migrations and create the first Super Admin (password typed in your own
terminal, never stored in a file):

```powershell
npm run db:migrate:upgrade   # 006–012: auth, audit, emergency/DTMF, recording, lab links, reminders
npm run db:migrate:domains   # 013–015: demo bank, per-domain users/roles, per-hospital data, connections
npm run build
$env:ADMIN_EMAIL="you@hospital.in"; $env:ADMIN_NAME="Your Name"
$env:ADMIN_PASSWORD = Read-Host -AsSecureString | ConvertFrom-SecureString -AsPlainText
npm run auth:create-admin; Remove-Item Env:ADMIN_PASSWORD
```

Then add other staff from **Administration → Users & Roles**: pick each
user's domain (hospital, bank, …) and a role of that domain's industry.

## Production documentation

| Topic | Doc |
|---|---|
| Status of every phase | [docs/IVR_DEVELOPMENT_TRACKER.md](docs/IVR_DEVELOPMENT_TRACKER.md) |
| What still has to be done before go-live | [docs/PRODUCTION_READINESS_REPORT.md](docs/PRODUCTION_READINESS_REPORT.md) |
| Staff login, roles, permissions | [docs/AUTHENTICATION_RBAC.md](docs/AUTHENTICATION_RBAC.md) |
| Domains, per-domain RBAC, where production systems plug in | [docs/DOMAINS_AND_RBAC.md](docs/DOMAINS_AND_RBAC.md) |
| Audit trail, masking, retention, DPDP checklist | [docs/AUDIT_AND_DATA_PROTECTION.md](docs/AUDIT_AND_DATA_PROTECTION.md) |
| Emergency routing and AI-failure fallback | [docs/EMERGENCY_FALLBACK.md](docs/EMERGENCY_FALLBACK.md) |
| Keypad menu | [docs/DTMF_CONFIGURATION.md](docs/DTMF_CONFIGURATION.md) |
| Call recording with consent | [docs/CALL_RECORDING.md](docs/CALL_RECORDING.md) |
| HMS adapter and secure lab reports | [docs/HMS_INTEGRATION.md](docs/HMS_INTEGRATION.md) |
| Banking IVR and the core banking adapter | [docs/CBS_INTEGRATION.md](docs/CBS_INTEGRATION.md) |
| Appointment reminders, DLT | [docs/OUTBOUND_NOTIFICATIONS.md](docs/OUTBOUND_NOTIFICATIONS.md) |
| Patient messages on WhatsApp | [docs/WHATSAPP_SETUP.md](docs/WHATSAPP_SETUP.md) |
| Deploying, Redis, monitoring, backup, rollback | [docs/DEPLOYMENT_GUIDE.md](docs/DEPLOYMENT_GUIDE.md) |

## Azure keys

Only Azure OpenAI is required for the voice IVR:

- `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY` — from the resource's *Keys and Endpoint* page
- `AZURE_OPENAI_DEPLOYMENT` — the **realtime (voice)** deployment, e.g. `gpt-realtime`.
  A chat model such as `gpt-5-mini` here makes every call fail (HTTP 400).
- `AZURE_OPENAI_CHAT_DEPLOYMENT` — optional chat model (e.g. `gpt-5-mini`) for
  "Import doctors from the web" in Hospital Workspace.

The backend uses the GA Realtime endpoint (`/openai/v1/realtime?model=…`); the
preview `api-version` endpoint was deprecated by Azure on 2026-04-30.
Azure AI Speech keys are not used by the IVR (only by old helper endpoints).

## How a call behaves

- **Languages** — the IVR answers in the caller's language (English, Tamil and
  mixed Tamil-English on the hospital line). After a tool call the detected
  language is pinned for that reply, because the model otherwise drifted.
- **Barge-in** — when the caller talks over the IVR it stops at once, the model
  is told how much of its reply was heard (`conversation.item.truncate`), and it
  answers the new words. Browser: the IVR Test page; phone: Twilio `clear` + marks.
- **Turn taking** — `semantic_vad` waits until the caller has finished the
  thought (a phone number said slowly is not cut off).
- **Transcripts** — `whisper-1` by default (no deployment needed). For better
  Tamil transcripts deploy `gpt-4o-mini-transcribe` and set
  `AZURE_OPENAI_TRANSCRIPTION_MODEL` to that deployment name. Transcripts are for
  staff; the voice model hears the audio itself.
- **Bookings** — the same patient (same mobile) cannot book the same doctor twice
  on one day, or two doctors at the same date and time; the existing booking is
  read back (and texted, once SMS is configured). The same doctor on another date
  (a follow-up) is booked normally. Reschedules follow the same rule.
- **Verification** — a new booking needs only the registered mobile number (the
  confirmation is texted to that number). Hearing, cancelling or rescheduling
  existing appointments, and reports or bills, also need the full name or date of
  birth. When no date of birth is on file the IVR asks for the name instead.
- **Family members** — several patients can share one mobile. The IVR asks who
  the appointment is for and books that person; someone not yet registered (a
  parent, a child) is registered on the same number, never by renaming the
  existing patient. Duplicate checks are per person, so a mother and son can see
  the same doctor the same day.
- **Escalation** — assigned to an available agent; not accepted within
  `ESCALATION_ACCEPT_TIMEOUT_SECONDS` (120) it goes back to the queue; a caller
  who leaves before an agent accepts closes it as *abandoned*.

## Phone calls

See [docs/TELEPHONY_AND_ESCALATION.md](docs/TELEPHONY_AND_ESCALATION.md).

## Tests

```powershell
cd backend-nestjs
npm test                          # build + 14 suites, no database or external services needed
npm run test:load -- --calls 50   # media-bridge load test against a local fake Azure server
cd ..
$env:IVR_ACCESS_TOKEN="<staff access token>"   # the API now needs a staff token
node ivr-conversation-test.mjs    # interactive IVR conversation tester (needs backend running)
```



``````````````````````````````````````````````````````````````````````
``````````````````````````````````````````````````````````````````````
                    admin creation
``````````````````````````````````````````````````````````````````````
``````````````````````````````````````````````````````````````````````

PS E:\React_projects\IVR\cloud-ivr-platform\backend-nestjs> $env:ADMIN_EMAIL="madhu30071998@gmail.com" 
>> 
PS E:\React_projects\IVR\cloud-ivr-platform\backend-nestjs> $env:ADMIN_NAME="Madhupriya"
PS E:\React_projects\IVR\cloud-ivr-platform\backend-nestjs> $env:ADMIN_PASSWORD = Read-Host "Madhu9421!@#"        
Madhu9421!@#: 
PS E:\React_projects\IVR\cloud-ivr-platform\backend-nestjs> $env:ADMIN_PASSWORD = Read-Host -AsSecureString | ConvertFrom-SecureString -AsPlainText
ConvertFrom-SecureString : A parameter cannot be found that matches parameter name 'AsPlainText'.
At line:1 char:76
+ ... D = Read-Host -AsSecureString | ConvertFrom-SecureString -AsPlainText
+                                                              ~~~~~~~~~~~~
    + CategoryInfo          : InvalidArgument: (:) [ConvertFrom-SecureString], ParameterBindingException
    + FullyQualifiedErrorId : NamedParameterNotFound,Microsoft.PowerShell.Commands.ConvertFromSecureStringCommand
 
PS E:\React_projects\IVR\cloud-ivr-platform\backend-nestjs> $securePassword = Read-Host "Madhu9421!@#" -AsSecureString             
Madhu9421!@#: 
PS E:\React_projects\IVR\cloud-ivr-platform\backend-nestjs> $env:ADMIN_PASSWORD = [System.Net.NetworkCredential]::new("", $securePassword).Password
PS E:\React_projects\IVR\cloud-ivr-platform\backend-nestjs> npm run auth:create-admin

> generic-ivr-platform-backend@0.1.0 auth:create-admin
> node scripts/create-admin.mjs

ADMIN_PASSWORD is not acceptable:
 - Password must be at least 12 characters.
 - Use at least three of: lowercase, uppercase, digits, symbols.
PS E:\React_projects\IVR\cloud-ivr-platform\backend-nestjs> $securePassword = Read-Host "Enter a new admin password" -AsSecureString
Enter a new admin password: ************
PS E:\React_projects\IVR\cloud-ivr-platform\backend-nestjs> $env:ADMIN_PASSWORD = [System.Net.NetworkCredential]::new("", $securePassword).Password
PS E:\React_projects\IVR\cloud-ivr-platform\backend-nestjs> npm run auth:create-admin

> generic-ivr-platform-backend@0.1.0 auth:create-admin
> node scripts/create-admin.mjs

Super Admin madhu30071998@gmail.com created. Sign in at /auth/login.
PS E:\React_projects\IVR\cloud-ivr-platform\backend-nestjs> 