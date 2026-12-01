# Call Recording and Consent (Phase 5)

Recording is **off by default** and, when turned on for a line, happens only
after the caller says yes. There is no "this call may be recorded" mode that
treats staying on the line as consent.

## Caller flow (`RecordingMode = consent_required`)

1. Before the assistant (or keypad menu) answers, Twilio asks in English and
   Tamil: *"We would like to record this call to improve our service. To allow
   recording, press 1. To continue without recording, press 2."*
2. | Caller | Result |
   |---|---|
   | presses **1**, or says yes / ஆம் / sari | consent `granted` → recording starts (Twilio REST, dual channel) → "This call will be recorded." |
   | presses **2**, says no / வேண்டாம் | `declined` → not recorded |
   | silence, other keys, unclear speech ("yes no") | `no_response` → not recorded |
   | presses **0** | emergency chain (Phase 3) — the emergency key always works |
3. The call continues with the assistant or the keypad menu as configured.
   The question is asked once per call.

The decision is stored on the call (`CallSessions.RecordingConsent`,
`RecordingConsentAt`, `RecordingConsentMethod` = dtmf / speech / timeout) and
audited (`recording.consent`, caller number masked).

## Storage

- Audio stays at **Twilio** (encrypted at rest by Twilio). The database keeps
  metadata only (`CallRecordings`: call, Twilio recording id, status,
  duration, deletion info) — no audio and no media URL.
- Staff listen through the backend: `GET /api/recordings/:id/audio`
  (`recordings:read`) and `/download` (`recordings:download`). The backend
  fetches from Twilio with the account credentials and streams the file
  (`Cache-Control: no-store`). The browser never sees a Twilio URL.
- A recording Twilio reports for a call **without consent on file** (e.g.
  started from the Twilio console) is deleted at Twilio immediately.

## Who can do what

| Permission | Roles |
|---|---|
| `recordings:read` (list, play) | Super Admin, Hospital Admin, Supervisor |
| `recordings:download` | Super Admin, Hospital Admin |
| `recordings:delete` | Super Admin, Hospital Admin |

Every list, play, download and delete is in the audit log. Page:
**Hospital IVR → Call Recordings**.

## Retention and deletion

- Retention type `call_recordings` (default 90 days, Data Protection page).
  The daily job deletes at Twilio first and marks the row deleted; if Twilio
  refuses, the row is kept and retried next run.
- Manual delete: Twilio delete first; if it fails the API returns 503 and
  nothing is marked deleted (so the list never claims audio is gone while it
  still exists).
- Patient erasure (Phase 2) does not yet delete that patient's recordings —
  delete them from the Recordings page (filter by call time).

## Configuration

Telephony page → **Emergency & keypad** on a line → *Call recording*:
Off / Ask the caller first. API: `PATCH /api/telephony/numbers/:id
{ recordingMode: "off" | "consent_required" }`.

Database: `database/mssql/009_call_recording.sql`.

Twilio callbacks (signed): `POST /api/telephony/voice/recording-consent`,
`POST /api/telephony/voice/continue`, `POST /api/telephony/recording/status`.

## Manual steps (blockers)

1. **Legal review** of the consent wording (English and Tamil) and the
   retention period; set `TELEPHONY_PROMPT_RECORDINGCONSENT_EN/_TA` to change
   the wording.
2. In Twilio Console → Voice → Settings → General: turn on **"Enforce HTTP
   Auth on Media URLs"**, so recordings cannot be fetched without credentials.
3. Optionally enable Twilio **Voice Recording Encryption** (public key) — the
   backend would then need the private key to decrypt for playback (not
   implemented; decide first).
4. Run `009_call_recording.sql`, set the line to *Ask the caller first*, and
   make a real test call: press 1, talk, hang up, check the recording plays.

## Tests

`backend-nestjs/test/recording.test.mjs` (in `npm test`): spoken consent
(English, Tamil, Tanglish; ambiguous = no); consent stored and audited with
masked caller; recording starts only after `granted`; repeated webhook does
not start a second recording; status callbacks idempotent; unconsented
recordings deleted; list masks the caller and hides deleted rows;
play/download audited; unfinished recordings refused; delete fails safely
when Twilio fails; retention purge with retry; call flow — consent question
before the assistant, 1 → recording + continue to the AI, silence → no
recording, 0 → emergency, not asked twice, status callback stored.

Not tested: a real Twilio recording (needs the account); playback of real
audio in the browser.
