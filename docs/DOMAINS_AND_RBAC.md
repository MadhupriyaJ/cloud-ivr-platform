# Domains, per-domain access, and where production systems plug in

The platform runs one voice IVR per **domain**. A domain is one client
organisation: today a hospital (Meenakshi Mission Hospital, `hospital`) and a
bank (`banking`); later any other industry. Each domain has its own greeting,
languages, intents, rules and prompts, its own phone numbers, its own staff
and agents, and its own data.

## Who sees what

| | Super admin | Domain staff (hospital, bank, …) |
|---|---|---|
| Domains | all; creates and deletes domains | only their own; can edit its greeting, languages, intents, rules, prompts |
| Domain code and industry | can change | cannot (they decide phone routing and permissions) |
| Conversations, recordings, escalations, analytics, call log | every domain | their domain only |
| Agents and escalation queue | every domain; may keep a shared agent pool | their domain's agents; their callers only go to their agents |
| Users | every user; picks each user's domain; may create super admins | their domain's users, with roles of their industry |
| Audit log | everything | what their own staff did |
| Industry pages | Hospital and Banking workspaces | only their industry's workspace |
| Phone numbers, legacy flow engine, system tools, global retention | yes | no |

Another domain's rows answer **404**, as if they did not exist.

### How it is enforced (backend)

| Piece | File |
|---|---|
| Roles, industry permissions, platform-only permissions | `backend-nestjs/src/modules/auth/permissions.ts` |
| A user's domain (`Users.DomainId`) → principal `domainId` + `industry` | `auth.service.ts` (`resolvePrincipal`, `domainOf`) |
| The domain put on every staff request | `auth.guard.ts` → `common/request-context.ts` |
| Query filters and 404 checks (`scopedDomainId`, `assertInScope`, `DomainParamGuard`) | `auth/domain-scope.ts` |
| User administration rules (own domain, role fits industry) | `auth/users.service.ts` |
| Live agent-desk feed filtered per viewer | `main.ts` (agent desk websocket) |
| IVR Test limited to the user's own domain | `realtime.service.ts` (`allowedDomainId`) |

Permissions are computed as: the role's permissions, minus platform-only ones
(unless super admin), minus every industry's permissions except the industry
of the user's own domain. A user who is not a super admin and has no domain
sees nothing (fail closed). Tests: `backend-nestjs/test/domain-rbac.test.mjs`.

### Roles

| Role | Given in | Notes |
|---|---|---|
| Super Admin | no domain | the platform operator |
| Hospital Admin | healthcare domains | domain admin |
| Bank Admin | banking domains | domain admin |
| Supervisor, Call Center Agent | any domain | get the industry permissions of their own domain |
| Receptionist, Doctor | healthcare domains | |
| Bank Officer | banking domains | |

## What the voice assistant can do per domain

A call's domain decides its tools, through one registry
(`backend-nestjs/src/modules/toolkits/domain-toolkit.registry.ts`):

| Industry (`Domains.IndustryType`) | Toolkit | Tools |
|---|---|---|
| `healthcare` / `hospital` | `HospitalToolsService` | doctors, slots, verify / register patient, book / cancel / reschedule, lab report status and secure links, bills |
| `banking` / `bank` | `BankingToolsService` | verify customer, balance, recent transactions, block card, cheque book, statement, service requests, loan status (no money movement) |
| anything else | none | talks with the domain's prompts and hands over to a person |

Both toolkits implement `DomainToolkit`
(`backend-nestjs/src/modules/realtime/domain-toolkit.ts`). The browser IVR
Test (`main.ts`) and phone calls (`telephony-bridge.service.ts`) only use the
registry and never name an industry.

## Where production systems plug in

Today both domains run on **mock data**: the hospital on the platform's own
hospital tables, the bank on the demo `Bank*` tables. In production the IVR
talks to the client's own system through **one adapter per industry**. Nothing
else changes: not the voice tools, not the safety rules, not the UI.

### Hospital → the hospital's HMS

| | |
|---|---|
| Interface the HMS must satisfy | `HmsAdapter` in `backend-nestjs/src/modules/hospital/hms/hms.types.ts` |
| Mock (today) | `DatabaseHmsAdapter` (`hms/database-hms.adapter.ts`), the platform's `Patients`, `Doctors`, `Appointments`, … tables |
| Production adapter | `HttpHmsAdapter` (`hms/http-hms.adapter.ts`), which calls the HMS REST API |
| Where the choice is made | `createHmsAdapter()` in `hospital/hospital.module.ts` |
| Switch | `HMS_PROVIDER=http` + `HMS_BASE_URL`, `HMS_AUTH_TYPE`, keys (`.env.example`) |
| Contract for the hospital's IT team | [HMS_INTEGRATION.md](HMS_INTEGRATION.md) |
| Health check | `GET /api/integrations/hms/health` |

If the HMS cannot speak that REST contract, write a small integration service
in front of it that does, or implement `HmsAdapter` directly for its API
(for example HL7/FHIR) and return it from `createHmsAdapter()`.

### Bank → the bank's core banking system (CBS)

| | |
|---|---|
| Interface the CBS must satisfy | `CbsAdapter` in `backend-nestjs/src/modules/banking/cbs/cbs.types.ts` |
| Mock (today) | `MockCbsAdapter` (`cbs/mock-cbs.adapter.ts`), the `Bank*` tables from `013_banking_mock.sql` (in memory until that migration runs) |
| Production adapter | `HttpCbsAdapter` (`cbs/http-cbs.adapter.ts`), which calls the bank's CBS / API gateway |
| Where the choice is made | `createCbsAdapter()` in `banking/banking.module.ts` |
| Switch | `CBS_PROVIDER=http` + `CBS_BASE_URL`, `CBS_AUTH_TYPE`, keys (`.env.example`) |
| Contract for the bank's IT team | [CBS_INTEGRATION.md](CBS_INTEGRATION.md) |

Banks usually expose the CBS only through their own API gateway, often with
mutual TLS and IP allow-listing. `CBS_INTEGRATION.md` lists what to ask the
bank for.

### A misconfigured adapter

Both factories log an error and fall back to the mock, so the line keeps
answering. Watch the start-up log and the health endpoint after a change.

## Adding a new domain

1. **Same industry (another hospital or bank):** as super admin, **IVR Setup
   → Create Domain** with the industry, then add its users (pick the domain)
   and agents, and map its phone number to the domain.
2. **New industry (e.g. insurance):**
   - write its adapter interface, a mock, and an HTTP adapter, as for banking;
   - write a toolkit implementing `DomainToolkit` and add it to `DomainToolkitRegistry`;
   - add its permissions to `INDUSTRY_PERMISSIONS` and its roles to `ROLE_SCOPE` in `permissions.ts`;
   - add its page and menu entry (`menu.config.tsx`, gated by its permission).

## Known limits (next steps)

- **One HMS and one CBS per deployment.** The adapter settings come from
  environment variables, so two hospitals on one deployment would share one
  HMS connection. Per-domain adapter settings (the unused
  `DomainAdapterConfigs` table is the place) are the next step before a
  second client of the same industry goes live.
- The platform's own hospital tables (`Patients`, `Appointments`) have no
  `DomainId`. That is fine while the mock serves one hospital; with a real
  HMS per hospital, the data lives in each HMS anyway.

## Database

`database/mssql/014_domain_rbac.sql` (run with `npm run db:migrate:domains`,
together with the demo bank `013_banking_mock.sql`):
- adds `Users.DomainId` and `Agents.DomainId`;
- adds the Bank Admin and Bank Officer roles;
- places existing non-super-admin users and agents in the `hospital` domain.
