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
hospital tables, the bank on the demo `Bank*` tables. In production each
domain talks to **its own client's system** through one adapter per industry.
Nothing else changes: not the voice tools, not the safety rules, not the UI.

### Each domain's connection (Integrations page)

The super admin sets each domain's connection under **Settings →
Integrations** (`integrations:manage`, super admin only). For every call,
reminder, report link and staff screen, the domain's adapter is chosen in
this order:

| Order | Source | Used for |
|---|---|---|
| 1 | The domain's own connection (table `DomainIntegrations`) | that hospital's HMS / that bank's CBS over HTTPS |
| 2 | The deployment default in `.env` (`HMS_*`, `CBS_*`) | single-client deployments |
| 3 | Built-in data | the platform's hospital tables, **limited to that hospital**; the demo bank |

- Secrets (API key, bearer token, OAuth client secret) are encrypted with
  AES-256-GCM using `INTEGRATION_SECRETS_KEY`. They are never returned by the
  API: the page only shows which ones are set.
- A saved change applies at once on that server, and within 30 s on the others.
- **Test connection** calls the system's health endpoint with the saved settings.
- A connection that cannot be used is logged, and that domain serves built-in data until it is fixed.

Code: `IntegrationsService` (`src/modules/integrations/`), with
`HmsAdapters` (`hospital/hms/hms-adapters.ts`) and `CbsAdapters`
(`banking/cbs/cbs-adapters.ts`) built on `PerDomainAdapters`.

**Onboarding a client whose system speaks our REST contract needs no code
and no `.env` change:** create the domain, then fill in its connection on the
Integrations page.

### Hospital → the hospital's HMS

| | |
|---|---|
| Interface the HMS must satisfy | `HmsAdapter` in `backend-nestjs/src/modules/hospital/hms/hms.types.ts` |
| Built-in (today) | `DatabaseHmsAdapter` (`hms/database-hms.adapter.ts`): the platform's `Patients`, `Doctors`, `Appointments`, … tables, bound to one hospital |
| Production adapter | `HttpHmsAdapter` (`hms/http-hms.adapter.ts`), which calls the HMS REST API |
| Where the choice is made | `HmsAdapters` (`hms/hms-adapters.ts`) |
| Contract for the hospital's IT team | [HMS_INTEGRATION.md](HMS_INTEGRATION.md) |
| Health check | `GET /api/integrations/hms/health` (the user's own hospital) |

If the HMS cannot speak that REST contract, write a small integration service
in front of it that does, or implement `HmsAdapter` for its API (for example
HL7/FHIR) and return it from `HmsAdapters.httpAdapter()` for that domain.

### Bank → the bank's core banking system (CBS)

| | |
|---|---|
| Interface the CBS must satisfy | `CbsAdapter` in `backend-nestjs/src/modules/banking/cbs/cbs.types.ts` |
| Built-in (today) | `MockCbsAdapter` (`cbs/mock-cbs.adapter.ts`): the demo `Bank*` tables from `013_banking_mock.sql` (in memory until that migration runs). One shared demo bank, never a real bank's data |
| Production adapter | `HttpCbsAdapter` (`cbs/http-cbs.adapter.ts`), which calls the bank's CBS / API gateway |
| Where the choice is made | `CbsAdapters` (`cbs/cbs-adapters.ts`) |
| Contract for the bank's IT team | [CBS_INTEGRATION.md](CBS_INTEGRATION.md) |

Banks usually expose the CBS only through their own API gateway, often with
IP allow-listing and mutual TLS. **Mutual TLS (a client certificate) is not
supported by the HTTP adapters yet.** Add it before a bank that requires it
goes live.

## Each hospital's data

Hospital data on the platform's own tables is kept per hospital:

- Doctors and departments carry `DomainId`.
- Patients carry `DomainId` (the same mobile at two hospitals is two patients).
- Appointments belong to their doctor's hospital.

What that means in practice:

- A call reaches only its hospital's doctors and patients.
- A booking with another hospital's doctor is refused.
- Reminders go out per hospital, under its own name.
- Report links read from the hospital that sent them.
- Hospital Workspace staff see only their hospital. The super admin picks a hospital at the top of the page.

Tests: `backend-nestjs/test/domain-data.test.mjs`.

## Adding a new domain

1. **Same industry (another hospital or bank):**
   - as super admin, **IVR Setup → Create Domain** with the industry;
   - set its connection on **Integrations** (or leave it on built-in data);
   - add its users (pick the domain) and agents;
   - map its phone number to the domain.
2. **New industry (e.g. insurance):**
   - write its adapter interface, a mock, an HTTP adapter and a `PerDomainAdapters` subclass, as for banking;
   - write a toolkit implementing `DomainToolkit` and add it to `DomainToolkitRegistry`;
   - add its permissions to `INDUSTRY_PERMISSIONS` and its roles to `ROLE_SCOPE` in `permissions.ts`;
   - add its page and menu entry (`menu.config.tsx`, gated by its permission).

## Database

`npm run db:migrate:domains` runs:
- `013_banking_mock.sql`: the demo bank tables;
- `014_domain_rbac.sql`:
  - adds `Users.DomainId` and `Agents.DomainId`;
  - adds the Bank Admin and Bank Officer roles;
  - places existing non-super-admin users and agents in the `hospital` domain;
- `015_domain_data.sql`:
  - adds `Patients.DomainId`, `NotificationLog.DomainId` and `ReportAccessLinks.DomainId`;
  - adds the `DomainIntegrations` table;
  - places existing rows in the `hospital` domain.
