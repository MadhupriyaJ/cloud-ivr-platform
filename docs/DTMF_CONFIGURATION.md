# Keypad (DTMF) Backup (Phase 4)

Keys work in two places; the AI conversation is unchanged for callers who
just talk.

| Where | How |
|---|---|
| **During an AI call** (default, `ai_first`) | Twilio sends `dtmf` events on the media stream. **0** → emergency routing (Phase 3), **9** → a person, **1/2/3** → the assistant is told what the caller chose and continues in their language. Unknown keys are ignored. |
| **Keypad menu** (`menu_first`, or automatically when Azure is not configured) | Twilio plays the menu with `<Gather>` before the assistant. Keys or a spoken word select an option. Choosing 1/2/3 then connects the assistant with that intent; 0 dials the emergency chain without the AI; 9 dials the human backup chain. |

## Default menu

| Key | Action | Caller hears (English / Tamil) |
|---|---|---|
| 0 | emergency | "For a medical emergency, press 0." / "அவசர மருத்துவ உதவிக்கு, 0 ஐ அழுத்தவும்." |
| 1 | intent: appointment booking | "To book an appointment, press 1." |
| 2 | intent: appointment status, change or cancellation | "To check, change or cancel an appointment, press 2." |
| 3 | intent: lab report assistance | "For lab reports, press 3." |
| 9 | human | "To speak to a staff member, press 9." |
| * | repeat | "To hear these options again, press star." |

Timeout 6 s, 2 retries, speech fallback on.

## Behaviour

- **Timeout** (no key): the menu is repeated; after `maxRetries` the caller is connected to a person.
- **Invalid key**: "Sorry, that is not one of the options" (English + Tamil), then the menu; after `maxRetries`, a person.
- **Repeat** (`*`): the menu again.
- **Speech-to-DTMF fallback**: with `speechFallback`, `<Gather input="dtmf speech">` also accepts a spoken word. Emergency words ("emergency", "ambulance", "அவசரம்", "avasaram") always win; then spoken digits ("one", "ஒன்று", "onnu"); then each option's keywords. Recognition language: `TELEPHONY_MENU_SPEECH_LANGUAGE` (default `en-IN`; romanised Tamil keywords are included for that reason).
- **Emergency priority**: every menu must contain an emergency option (rejected otherwise); emergency selection skips the AI entirely and is flagged on the call (`IsEmergency`).
- **Multilingual prompts**: built from each option's labels, in `TELEPHONY_PROMPT_LANGUAGES` order (default English then Tamil), with the Twilio voices from `TELEPHONY_VOICE_EN/_TA`.
- The chosen key is stored in `CallSessions.MenuSelection` (`speech:1` when spoken).

## Configuring a line

Telephony page → **Emergency & keypad** on a number:

- **How calls are answered**: AI assistant first (default) or Keypad menu first.
- **Keypad menu (JSON)**: starts from the default; validated on save.

```json
{
  "greeting": { "en": "Welcome to City Hospital.", "ta": "சிட்டி மருத்துவமனைக்கு வரவேற்கிறோம்." },
  "options": [
    { "digit": "0", "action": "emergency", "label": { "en": "For a medical emergency", "ta": "அவசர மருத்துவ உதவிக்கு" }, "keywords": ["emergency", "அவசரம்"] },
    { "digit": "1", "action": "intent", "intent": "appointment booking", "label": { "en": "To book an appointment", "ta": "சந்திப்பு முன்பதிவு செய்ய" } },
    { "digit": "9", "action": "human", "label": { "en": "To speak to a staff member", "ta": "ஊழியருடன் பேச" } }
  ],
  "timeoutSeconds": 6,
  "maxRetries": 2,
  "speechFallback": true
}
```

| Field | Rules |
|---|---|
| `digit` | `0`–`9`, `*`, `#`; unique |
| `action` | `emergency`, `human`, `intent`, `repeat` |
| `intent` | required for `intent`; English text given to the assistant |
| `label.en` / `label.ta` | at least one; spoken as "<label>, press <digit>" |
| `keywords` | optional spoken words for this option |
| `timeoutSeconds` | 3–20 |
| `maxRetries` | 0–5 |

Stored in `PhoneNumbers.DtmfMenuJson` / `MenuMode`
(`database/mssql/008_emergency_dtmf.sql`). API:
`PATCH /api/telephony/numbers/:id {dtmfMenuJson, menuMode, emergencyNumber}`
(`telephony:write`); invalid menus are rejected with the list of problems.

## Webhooks (all Twilio-signed, no staff token)

| Route | Purpose |
|---|---|
| `POST /api/telephony/voice/menu` | play the menu |
| `POST /api/telephony/voice/menu/selection?retry=n` | key or speech result |
| `POST /api/telephony/voice/menu/timeout?retry=n` | no input |

## Tests

`backend-nestjs/test/fallback-dtmf.test.mjs`: default menu actions;
validation (missing emergency option, bad JSON, duplicate digits, ranges);
speech fallback (English, Tamil script, romanised Tamil, spoken digits);
prompts in both languages; controller — 0 → emergency dial and call flagged,
1 → AI stream with `menuIntent`, 9 → person, invalid → message and retry,
retries exhausted → person, timeout → menu again, spoken "avasaram" →
emergency, `menu_first` line answers with the menu, no Azure → menu; bridge —
keys during an AI call (1 → note to the model, 9 → escalation and transfer,
0 → emergency even while an escalation is in progress).

Not tested here: Twilio's own recognition of spoken Tamil in `<Gather>`
(depends on Twilio's speech models); try it on a real call.

## Manual steps

- Decide per line whether to answer with the AI or the menu first.
- Review the Tamil wording of the prompts with hospital staff.
- Place a real test call and press each key.
