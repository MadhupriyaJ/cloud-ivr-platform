# Patient messages on WhatsApp

Until the hospital's SMS DLT registration is approved, booking confirmations,
appointment details, reminders and lab-report codes/links go to the patient's
registered mobile **on WhatsApp**. Switching to SMS later is one setting
(`MESSAGING_CHANNEL=sms`); nothing else changes.

The backend talks to Meta's **WhatsApp Cloud API** directly. No extra
provider or package is needed.

## 1. Meta account and app (one time)

1. **Meta Business account** for the hospital: <https://business.facebook.com>.
2. <https://developers.facebook.com> → **My Apps → Create app** → type
   **Business** → add the **WhatsApp** product.
3. **WhatsApp → API Setup** shows:
   - a **test phone number** you can use straight away, and its
     **Phone number ID** → `WHATSAPP_PHONE_NUMBER_ID`
   - a temporary access token (valid 24 hours), fine for a first try.
   In test mode, messages only reach numbers added under **"To"** (up to 5).
   Add your own mobile there.
4. **Permanent token:** Business settings → **Users → System users** → add a
   system user (admin) → **Generate token** for the app with
   `whatsapp_business_messaging` and `whatsapp_business_management`
   → `WHATSAPP_ACCESS_TOKEN`.
5. **App secret:** App settings → Basic → *App secret* → `WHATSAPP_APP_SECRET`.

To go live, add the hospital's own number (one not already used on the WhatsApp
app), get the display name approved and complete **business verification** in
Business settings.

## 2. Message templates (WhatsApp Manager → Message templates)

A message the hospital starts must be an approved template. Create these with
the **same names**, language **English** (or set `WHATSAPP_TEMPLATE_LANGUAGE`
and the names below via `WHATSAPP_TEMPLATE_<KEY>` if you use others). The
values must stay in this order; the wording can change.

| Name | Category | Text |
|---|---|---|
| `booking_confirmed` | Utility | {{1}}: appointment confirmed for {{2}} with {{3}} ({{4}}) on {{5}} at {{6}}. Booking reference {{7}}. To cancel or change, please call us. |
| `appointment_details` | Utility | {{1}}: {{2}} has an appointment with {{3}} ({{4}}) on {{5}} at {{6}}. Booking reference {{7}}. To change it, please call us. |
| `appointment_reminder` | Utility | {{1}}: reminder of the appointment for {{2}} with {{3}} ({{4}}) on {{5}} at {{6}}. Booking reference {{7}}. To change it, please call us. |
| `lab_otp` | **Authentication** | Meta's fixed text ("{{1}} is your verification code…") with a **Copy code** button |
| `phone_otp` | **Authentication** | Meta's fixed text ("{{1}} is your verification code…") with a **Copy code** button. Sent before any booking, cancellation or bank query |
| `lab_link` | Utility | Your lab report is ready. Open this secure link (valid for {{1}} hours) and enter the date of birth on file: {{2}} |

Values: {{1}} hospital name (`HOSPITAL_NAME`), {{2}} patient name, {{3}} doctor,
{{4}} department, {{5}} date, {{6}} time, {{7}} booking reference. Meta asks
for sample values when you submit, for example *Meenakshi Mission Hospital,
Meena Ramesh, Dr. M. Sampathkumar, Cardiology, 2026-12-03, 09:00, 39C82E*.
Approval usually takes minutes to a day.

## 3. Backend settings (`backend-nestjs/.env`)

```env
MESSAGING_CHANNEL=whatsapp
WHATSAPP_ACCESS_TOKEN=...            # never commit this
WHATSAPP_PHONE_NUMBER_ID=...
WHATSAPP_TEMPLATE_LANGUAGE=en
WHATSAPP_VERIFY_TOKEN=any-long-random-string-you-choose
WHATSAPP_APP_SECRET=...
```

Restart the backend. **Reminders → settings** shows `channel: whatsapp` and
`whatsappConfigured: true`.

## 4. Webhook: delivery receipts and STOP replies

In the app: **WhatsApp → Configuration → Webhook**

- Callback URL: `https://<PUBLIC_BASE_URL>/api/notifications/whatsapp/webhook`
- Verify token: the same value as `WHATSAPP_VERIFY_TOKEN`
- Subscribe to the **messages** field.

Every POST is checked against Meta's `X-Hub-Signature-256`, and requests
without a valid signature are refused. Delivered/read and failed receipts
update the Reminders page. A patient replying **STOP** (or நிறுத்து) stops
reminders, and **START** turns them back on, as with SMS.

## 5. Test

1. Add your mobile as a test recipient (step 1.3) and create the
   `booking_confirmed` template.
2. On the IVR Test page, book an appointment with **your** mobile number.
3. The WhatsApp confirmation arrives, and the IVR says a WhatsApp message was
   sent. If it doesn't arrive, the backend log shows the reason from Meta, for
   example `Template name does not exist in the translation` (name or language
   differs) or `Recipient phone number not in allowed list` (test mode).

## Things to know

- **Patient consent:** WhatsApp requires that patients agreed to get messages
  from the hospital. Mention WhatsApp in the privacy notice the IVR reads at
  registration and at the reception desk.
- **Cost:** Meta charges per template message (utility and authentication
  rates for India are listed on Meta's WhatsApp pricing page). Check current
  rates before going live.
- **No WhatsApp:** a patient without WhatsApp gets nothing (the IVR still reads
  the reference aloud). This is the gap SMS fills once DLT is approved.
- **Switching to SMS later:** register the DLT templates, set
  `MESSAGING_CHANNEL=sms` and the `NOTIFY_DLT_TEMPLATE_*` ids (see
  [OUTBOUND_NOTIFICATIONS.md](OUTBOUND_NOTIFICATIONS.md)). The booking code is
  unchanged.
