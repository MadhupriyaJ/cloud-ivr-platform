# Emergency Routing and AI-Failure Fallback (Phase 3)

**Rule:** a caller is never left waiting for the AI to recover, and an
emergency caller is never disconnected without being connected to a person
or told what to do.

## How it works

Every AI call's TwiML now ends with a redirect:

```xml
<Connect><Stream url="wss://…/telephony/media">…</Stream></Connect>
<Redirect method="POST">https://…/api/telephony/voice/fallback</Redirect>
```

Twilio only reaches that `<Redirect>` when the media stream ends while the
caller is still on the line — i.e. when the backend closes it on purpose.
A caller hanging up, or a normal agent transfer (REST redirect), never gets
there. So the bridge's job on any failure is simply: **record why, then close
the stream**. The fallback webhook then dials people. No Twilio REST call is
needed on this path, so it also works if the REST API or credentials fail.

```
 caller ──► Twilio ──► /voice/incoming ──► <Connect><Stream> ──► bridge ──► Azure Realtime
                                              │
          AI fails / emergency: bridge records reason, closes stream
                                              ▼
                                   <Redirect> /voice/fallback
                                              │
              emergency? ── yes ──► emergency chain ──► (no answer) next number … ──► spoken advice ×2
                         └─ no ───► backup chain ─────► (no answer) next number … ──► apology + callback note
```

## Scenarios

| Scenario | What the bridge does | Caller experience |
|---|---|---|
| Emergency words (English, Tamil, Tanglish, Hindi — existing detector) | flags the call emergency (memory + `CallSessions.IsEmergency`), records an urgent `emergency` escalation (waits at most 1.5 s for the database), closes the stream | "Connecting you to our emergency team now" (English + Tamil) → emergency number rings |
| Model calls `escalate_to_human` with `emergency: true` (new optional flag) | same | same |
| Caller presses **0** during the AI call (Phase 4) | same | same |
| Emergency while another escalation is already in progress | emergency overrides it | same |
| Azure not configured / auth failure (401/403) / wrong deployment (400/404) | no retry; reason `ai_not_configured` / `ai_auth_failed` | "Assistant not available, connecting you to our staff" → backup number |
| Azure unreachable / 5xx / network error | one retry after 0.5 s, then `ai_unavailable` | same, ~1 s later |
| Azure handshake hangs | gives up after `REALTIME_CONNECT_TIMEOUT_MS` (8 s), `ai_connect_timeout` | same |
| Azure drops mid-call | `ai_disconnected`; no reconnect (the model would have lost the conversation) | same |
| Session start fails (database, unknown domain) | `session_start_failed` | same |
| Incoming webhook itself fails (e.g. database down) | caught; `incoming_webhook_error` | backup number dialled straight away |
| Model invents a tool / hospital system errors 3 times in a row | escalation "Hospital system errors…" | normal transfer to a person |
| Speech recognition failure | counted and logged; the model still hears the audio, only the staff transcript is lost | no change |
| Call longer than `MAX_CALL_SECONDS` (30 min) | escalation to a person | normal transfer |
| Agent does not answer a transfer | existing requeue | message + callback; **emergency escalations always use the emergency chain** instead |
| No agent available | existing: number-level / global fallback number | unchanged |
| Backend completely down (Twilio cannot reach it) | — | Twilio's "Primary handler fails" TwiML Bin (manual step below) |

Every fallback is logged as one JSON line (`call.ai_fallback`,
`call.emergency`) and audited (`call.ai_fallback`, `call.emergency_routed`);
`CallSessions` stores `FallbackReason`, `FallbackAt`, `IsEmergency`,
`EmergencyRoutedAt`.

## Number chains (nothing is hard-coded)

| Chain | Order (empty entries skipped, duplicates removed) |
|---|---|
| Emergency | line's **Emergency number** → `TELEPHONY_EMERGENCY_NUMBER` → line's escalation number → `TELEPHONY_FALLBACK_AGENT_NUMBER` → `TELEPHONY_BACKUP_SUPPORT_NUMBER` |
| Backup (AI failed) | line's escalation number → `TELEPHONY_FALLBACK_AGENT_NUMBER` → `TELEPHONY_BACKUP_SUPPORT_NUMBER` |

Each number rings 25 s (emergency) / 30 s (backup); no answer moves to the
next. When the emergency chain is exhausted (or empty) the caller hears, twice,
"We could not connect you … please hang up and call your local emergency
number now" in English and Tamil. Put the actual number in that sentence with
`TELEPHONY_PROMPT_EMERGENCYADVICE_EN` / `_TA` (e.g. 108/112) — it is a
business decision, so it is configuration, not code.

An emergency call is never moved by a later agent assignment: the
`escalation.assigned` transfer is skipped for calls flagged emergency.

The Telephony page shows a red warning when no emergency or backup number is
configured, and lets you set an emergency number per line
(**Emergency & keypad** button).

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `TELEPHONY_EMERGENCY_NUMBER` | — | Global emergency desk (casualty / ER) |
| `TELEPHONY_FALLBACK_AGENT_NUMBER` | — | Existing global human fallback |
| `TELEPHONY_BACKUP_SUPPORT_NUMBER` | — | One more human number |
| `REALTIME_CONNECT_TIMEOUT_MS` | 8000 | Azure handshake limit |
| `MAX_CALL_SECONDS` | 1800 | Long-call hand-over |
| `TELEPHONY_PROMPT_LANGUAGES` | `en,ta` | Prompt languages and order |
| `TELEPHONY_VOICE_EN` / `_TA` | `Polly.Aditi` / `Google.ta-IN-Standard-A` | Twilio voices |
| `TELEPHONY_PROMPT_<KEY>_<LANG>` | built-in text | Override a prompt (`AIUNAVAILABLE`, `EMERGENCYCONNECTING`, `EMERGENCYRETRY`, `EMERGENCYADVICE`, `CONNECTINGAGENT`, `AGENTSUNAVAILABLE`) |

Database: `database/mssql/008_emergency_dtmf.sql` (additive).

## Manual steps (blockers)

1. **Choose and configure the emergency destination** (hospital decision):
   `TELEPHONY_EMERGENCY_NUMBER` in Render, and/or per line on the Telephony page.
   It must be a number that is staffed 24×7.
2. **Twilio "Primary handler fails"** — protects callers when the backend is down:
   Twilio Console → Phone Numbers → Manage → Active numbers → your number →
   Voice Configuration → *Primary handler fails* → **TwiML Bin** with:
   ```xml
   <Response>
     <Say language="en-IN">Sorry, our system is not available. Connecting you to our staff.</Say>
     <Dial timeout="30"><Number>+91XXXXXXXXXX</Number></Dial>
     <Say language="en-IN">Please hang up and call your local emergency number if this is an emergency.</Say>
   </Response>
   ```
   (replace the number with your 24×7 desk).
3. Optionally set `TELEPHONY_PROMPT_EMERGENCYADVICE_EN/TA` to name the emergency number callers should dial.
4. Run `database/mssql/008_emergency_dtmf.sql` on each database.
5. Place one real test call per line: say "chest pain" → you should hear the emergency prompt and the emergency phone should ring.

## Tests

`backend-nestjs/test/fallback-dtmf.test.mjs` (in `npm test`) runs the bridge
against a local fake Azure websocket:

- emergency words → emergency flag, urgent `emergency` escalation, stream closed, no agent transfer;
- `escalate_to_human` with `emergency: true` → same;
- Azure closes mid-call → `ai_disconnected` hand-off;
- Azure handshake never answers → `ai_connect_timeout` after 1 s (test setting);
- Azure unreachable → one retry → `ai_unavailable`;
- Azure not configured → `ai_not_configured`, no retry;
- three invented tool calls → escalation to a person;
- forged media stream → closed, no session.

Controller: AI failure → backup number; emergency → emergency number first,
next number on no-answer, hang-up only after a person answered; database
failure in the incoming webhook → backup number; an emergency call is not
pulled away by an agent assignment; state survives in the call log. Policy:
the exhausted emergency chain speaks the advice twice in English and Tamil;
no configured numbers is still never silent.

Not tested here: a real Twilio call (needs the number and credentials) and
the Twilio "Primary handler fails" bin (configured in Twilio, outside this
code).
