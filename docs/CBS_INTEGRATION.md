# Banking IVR: Core Banking System (CBS) integration

For the bank's IT team and the integrator connecting the voice IVR to the
bank's core banking system. Today the Banking IVR runs on a **mock bank**.
This document says what the IVR needs from the real one and where it plugs
in.

## Where production hooks in

There is exactly one place, and each bank domain has its own connection:

| What | File |
|---|---|
| The contract (interface) | `backend-nestjs/src/modules/banking/cbs/cbs.types.ts` → `CbsAdapter` |
| Mock bank (today) | `backend-nestjs/src/modules/banking/cbs/mock-cbs.adapter.ts` (`CBS_PROVIDER=mock`) |
| Real bank (production) | `backend-nestjs/src/modules/banking/cbs/http-cbs.adapter.ts` (`CBS_PROVIDER=http`) |
| Which one runs | `CbsAdapters` in `backend-nestjs/src/modules/banking/cbs/cbs-adapters.ts`: the bank domain's own connection (**Settings → Integrations**), else `CBS_*` in `.env`, else the mock |

The voice tools (`banking-tools.service.ts`) and the staff Bank Workspace
only ever call `CbsAdapter`. Switching to the bank's system needs no code
change, only these steps:

1. The bank (or its API gateway / middleware) exposes the REST contract
   below.
2. As super admin, open **Settings → Integrations** for the bank's domain:
   base URL, authentication and keys, then **Test connection**. (For a
   single-bank deployment, the `CBS_*` settings with `CBS_PROVIDER=http` in
   `.env` do the same for every bank domain without its own connection.)
3. Restart, then check `GET /api/banking/health`.

If the bank's API looks different and cannot be fronted by a gateway, write a
new class that `implements CbsAdapter` (copy `http-cbs.adapter.ts`) and return
it from `CbsAdapters.httpAdapter()` for that domain. Nothing else changes.

## What the IVR does on a bank line

| Tool | Needs from the CBS |
|---|---|
| `verify_customer` | find customers by registered mobile; verify mobile + ONE of date of birth / last 4 of a card / customer ID |
| `get_account_balance` | accounts with available and ledger balance |
| `get_recent_transactions` | latest N transactions of an account (max 10 spoken) |
| `block_card` | permanent block (hotlist) of a card, with a reference |
| `request_cheque_book`, `request_statement` | create a service request, with a reference |
| `list_service_requests` | the customer's requests and their status |
| `get_loan_status` | outstanding, EMI and next EMI date |

The IVR moves **no money**. There are no transfer, payment or bill-pay tools,
and callers are sent to net banking, the app or a branch.

These rules are enforced in code, not left to the AI model:

- No account data until `verify_customer` succeeds in the same call.
- Three failed verifications lock the call, and the caller is handed to
  staff.
- Card blocks and requests are read back. They happen only after the
  caller's "yes" in a **later** turn.
- The IVR never asks for or accepts a full card number, CVV, PIN, OTP or
  password.

## REST contract (`CBS_PROVIDER=http`)

Base URL `CBS_BASE_URL`, JSON in and out, all paths relative to it. Amounts
are rupees as decimal numbers with paise (`12500.5`).

| Method and path | Request | Response |
|---|---|---|
| `GET /customers?phone=9123456780` | 10-digit mobile | `[Customer]` (empty if none) |
| `GET /customers?search=text&limit=25` | staff search (name, customer ID, mobile digits) | `[Customer]` |
| `GET /customers/{id}` | | `Customer` (404 if unknown) |
| `POST /customers/verify` | `{ phone, dateOfBirth?, cardLast4?, customerId? }` (one factor set) | `{ verified: true, customer: Customer }` or `{ verified: false, reason: "not_found" \| "mismatch" \| "customer_blocked" }` |
| `GET /customers/{id}/accounts` | | `[Account]` |
| `GET /accounts/{id}/transactions?limit=5` | newest first | `[Transaction]` |
| `GET /customers/{id}/cards` | | `[Card]` |
| `POST /cards/{id}/block` | `{ reason: "lost" \| "stolen" \| "damaged" \| "suspected_fraud" \| "other", channel: "ivr" }` + `Idempotency-Key` | `{ id, last4, status: "blocked", blockReference, alreadyBlocked }` |
| `GET /customers/{id}/service-requests` | | `[ServiceRequest]` |
| `POST /service-requests` | `{ customerId, kind: "cheque_book" \| "statement" \| "card_replacement" \| "other", accountId?, details, channel: "ivr" }` + `Idempotency-Key` | `ServiceRequest` |
| `GET /service-requests?status=open&limit=100` | staff queue | `[ServiceRequest]` |
| `PATCH /service-requests/{id}` | `{ status: "in_progress" \| "completed" \| "rejected" }` + `Idempotency-Key` | `ServiceRequest` |
| `GET /customers/{id}/loans` | | `[Loan]` |
| `GET /bank-profile` *(optional)* | | `{ products: [string], branches: [{ name, city, hours }], helpline }` |
| `GET /health` | | any 2xx |

Shapes (required fields in **bold**):

```text
Customer       { **id**, code (customer ID / CIF), **fullName**, **phone** (E.164), status, segment, branch }
Account        { **id**, **last4** | maskedNumber | number, type, currency, **availableBalance**, ledgerBalance, status }
Transaction    { **id**, **postedAt** (ISO), description, **amount**, direction ("credit"|"debit"|"CR"|"DR"), balanceAfter }
Card           { **id**, **last4**, type ("debit"|"credit"), network, status ("active"|"blocked"|...), linkedAccountLast4, blockReference }
ServiceRequest { **id**, reference, **customerId**, kind, status, accountLast4, details {}, channel, **createdAt**, updatedAt }
Loan           { **id**, **last4** | number, type, **outstanding**, **emi**, nextEmiDate (YYYY-MM-DD), status }
```

**Send last-4 digits, not full numbers.** If an account, card or loan number
comes back in full anyway, the adapter cuts it to the last 4 digits before
anything else sees it.

### Errors

| Status | IVR treats it as | Caller hears |
|---|---|---|
| 400 / 422 | `invalid_request` (not retried) | details are checked again with the caller |
| 401 / 403 | `auth` (token dropped and fetched again) | "system not reachable", offer of staff |
| 404 | `not_found` | "no such record" |
| 409 | `conflict` (e.g. card already closed) | offer of staff |
| 429 / 5xx / timeout / network | `unavailable` (retried) | "system not reachable", offer of staff |

Repeated system errors in one call hand the caller to a person
automatically.

### Idempotency

Every write sends an `Idempotency-Key` header. The same key must return the
**same** result and never act twice. The IVR derives keys from the call and
the request:

- block: call + card;
- cheque book: call + account + leaves;
- statement: call + account + period.

So a network retry, or the AI repeating itself, cannot block twice or raise
two requests. Blocking an already blocked card should return its existing
`blockReference` with `alreadyBlocked: true`.

## Settings (`backend-nestjs/.env`)

```env
CBS_PROVIDER=http                 # mock (default) | http
CBS_BASE_URL=https://api.bank.example/ivr/v1
CBS_AUTH_TYPE=oauth2              # api_key | bearer | oauth2
CBS_API_KEY=...                   # api_key
CBS_API_KEY_HEADER=X-Api-Key      # api_key, default X-Api-Key
CBS_BEARER_TOKEN=...              # bearer
CBS_TOKEN_URL=https://login.bank.example/oauth2/token   # oauth2 client credentials
CBS_CLIENT_ID=...
CBS_CLIENT_SECRET=...
CBS_SCOPE=ivr.read ivr.write
CBS_TIMEOUT_MS=8000               # per request, 500–60000
CBS_RETRIES=2                     # 0–5, backoff 0.3 s, 0.9 s, ...
```

- Only `https://` URLs are accepted (localhost is allowed for development).
- A wrong or incomplete `http` configuration logs an error and falls back to
  the mock bank, so the line keeps answering. `GET /api/banking/health`
  shows which provider is live.
- **Mutual TLS**, if the bank requires it, is best terminated at the bank's
  API gateway or a sidecar proxy next to this backend. Point
  `CBS_BASE_URL` at that proxy, and keep the client certificate out of this
  application's settings.
- **IP allow-listing:** give the bank the backend's outbound IP addresses.

## Data protection

- The bank's data stays in the CBS. The IVR does not copy balances,
  transactions or cards into its own database. Staff screens read through
  the adapter live.
- The IVR stores only:
  - call transcripts, which may contain what was spoken (amounts, last-4
    digits);
  - audit records of every tool call, with the caller's number masked
    (`+91******6780`);
  - call recordings, if enabled.
  Retention for these is set on the Data Protection page.
- No full account number, card number, CVV, PIN or OTP is ever requested,
  spoken, stored or logged.
- Staff access is limited to bank roles: `bank_customers:read`,
  `bank_service_requests:read` / `:write`, `bank_cards:manage`. Customer
  views, card blocks and status changes are audited.

## The mock bank (today)

`CBS_PROVIDER=mock` serves a demo bank from the `Bank*` tables
(`database/mssql/013_banking_mock.sql`). Until that script has run, it serves
the same data from memory, and changes last until restart.

| Customer | Mobile | Date of birth | Card last 4 | Has |
|---|---|---|---|---|
| Madhupriya (BNK-1001) | 8838756536 | 1998-07-30 | 4821 | savings |
| Lakshmi Priya (BNK-1002) | 9000000002 | 1990-03-14 | 7302 | savings, open cheque book request |
| Karthik Ramesh (BNK-1003) | 9123456780 | 1988-11-02 | 5566 debit, 9014 credit | savings + current, home loan |
| Arun Kumar (BNK-1004) | 9876500011 | 1979-05-21 | 3318 | current, business loan |
| Meena Sundaram (BNK-1005) | 9876500022 | 1958-01-09 | 6240 (1187 blocked) | savings + fixed deposit |

## Go-live checklist

- [ ] The bank's endpoints answer the contract above on a test (UAT) environment.
- [ ] `CBS_PROVIDER=http` plus credentials are set, and `GET /api/banking/health` returns `ok: true` with `provider: "http"`.
- [ ] On the IVR Test page with a UAT customer:
  - [ ] verifying with each factor works;
  - [ ] three wrong answers lock the call.
- [ ] Balance and the last 5 transactions match the bank's own screens.
- [ ] A card is blocked once:
  - [ ] repeating it returns the same reference;
  - [ ] the card shows as blocked in the CBS.
- [ ] A cheque book and a statement request appear in the bank's queue, and are not duplicated on repeat.
- [ ] With the CBS stopped, the caller hears an apology and is offered staff.
- [ ] Transcripts and audit records contain no full account or card numbers.
- [ ] Bank staff accounts are created with bank roles only, and see only the banking domain.

## Tests

`node test/banking.test.mjs` (after `npm run build`) checks the following
offline:

- verification, lockout, masking and the confirmation gate;
- idempotency;
- the HTTP adapter's URLs, headers, retries and response validation;
- provider selection.
