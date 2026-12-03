/**
 * Outbound message templates.
 *
 * India (TRAI DLT): every transactional/service SMS must match a template
 * registered by the hospital (principal entity) with its operator, and the
 * variable parts must be exactly where the registered template has `{#var#}`.
 * The texts below are the platform defaults; once a template is approved,
 * put the approved text in NOTIFY_TEMPLATE_<KEY> (with {placeholders}) and its
 * id in NOTIFY_DLT_TEMPLATE_<KEY>. With SMS_REQUIRE_DLT=true, a message whose
 * template has no id is not sent.
 */

export type TemplateKey = 'appointment_reminder';

const DEFAULTS: Record<TemplateKey, string> = {
  appointment_reminder:
    '{org}: reminder of your appointment with {doctor} ({department}) on {date} at {time}. Ref {ref}. To change it, call us.{optout}',
};

export function renderTemplate(key: TemplateKey, vars: Record<string, string>): { body: string; templateKey: string; dltTemplateId: string | null } {
  const envKey = key.toUpperCase();
  const template = (process.env[`NOTIFY_TEMPLATE_${envKey}`] || DEFAULTS[key]).trim();
  const optOut = (process.env.NOTIFY_OPT_OUT_TEXT ?? ' Reply STOP to stop reminders.').replace(/\s+$/, '');
  const body = template.replace(/\{(\w+)\}/g, (_, name: string) => (name === 'optout' ? optOut : String(vars[name] ?? '')));
  return {
    body: body.slice(0, 600),
    templateKey: key,
    dltTemplateId: (process.env[`NOTIFY_DLT_TEMPLATE_${envKey}`] || '').trim() || null,
  };
}

/**
 * Every message the platform sends, with the values it carries, in order.
 *
 * WhatsApp: a message the hospital starts (not a reply within 24 hours of the
 * patient writing) must be a template approved by Meta; the values are sent
 * separately and fill {{1}}, {{2}}, … in this order. Create each template in
 * WhatsApp Manager with `whatsappText` (or your own wording with the same
 * values in the same order) under the name in WHATSAPP_TEMPLATE_<KEY>
 * (default: the key itself) and the language in WHATSAPP_TEMPLATE_LANGUAGE.
 *
 * SMS uses the finished text the caller passes instead (DLT, see above).
 */
export type MessageKey = 'booking_confirmed' | 'appointment_details' | 'appointment_reminder' | 'lab_otp' | 'lab_link' | 'phone_otp';

export const MESSAGE_TEMPLATES: Record<MessageKey, { params: string[]; category: 'UTILITY' | 'AUTHENTICATION'; whatsappText: string }> = {
  booking_confirmed: {
    params: ['org', 'patient', 'doctor', 'department', 'date', 'time', 'ref'],
    category: 'UTILITY',
    whatsappText:
      '{{1}}: appointment confirmed for {{2}} with {{3}} ({{4}}) on {{5}} at {{6}}. Booking reference {{7}}. To cancel or change, please call us.',
  },
  appointment_details: {
    params: ['org', 'patient', 'doctor', 'department', 'date', 'time', 'ref'],
    category: 'UTILITY',
    whatsappText:
      '{{1}}: {{2}} has an appointment with {{3}} ({{4}}) on {{5}} at {{6}}. Booking reference {{7}}. To change it, please call us.',
  },
  appointment_reminder: {
    params: ['org', 'patient', 'doctor', 'department', 'date', 'time', 'ref'],
    category: 'UTILITY',
    whatsappText:
      '{{1}}: reminder of the appointment for {{2}} with {{3}} ({{4}}) on {{5}} at {{6}}. Booking reference {{7}}. To change it, please call us.',
  },
  lab_otp: {
    params: ['code'],
    category: 'AUTHENTICATION',
    // Authentication templates use Meta's fixed text and a "Copy code" button.
    whatsappText: '{{1}} is your verification code. For your security, do not share this code.',
  },
  phone_otp: {
    params: ['code'],
    category: 'AUTHENTICATION',
    // Proves the caller has the mobile they gave, before bookings or bank queries.
    whatsappText: '{{1}} is your verification code. For your security, do not share this code.',
  },
  lab_link: {
    params: ['hours', 'link'],
    category: 'UTILITY',
    whatsappText: 'Your lab report is ready. Open this secure link (valid for {{1}} hours) and enter the date of birth on file: {{2}}',
  },
};

/** Ordered template values for a message, or null when a value is missing. */
export function templateParams(key: string, vars: Record<string, string | number | null | undefined> | undefined): string[] | null {
  const spec = MESSAGE_TEMPLATES[key as MessageKey];
  if (!spec || !vars) return null;
  const values = spec.params.map((name) => cleanParam(vars[name]));
  return values.every(Boolean) ? values : null;
}

/** WhatsApp refuses values with new lines, tabs or long runs of spaces, and empty values. */
function cleanParam(value: unknown): string {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {4,}/g, '   ')
    .trim()
    .slice(0, 300);
}

/** Words that stop / restart reminders in an inbound SMS (English, Tamil, Tanglish). */
export function optOutIntent(text: string | null | undefined): 'stop' | 'start' | null {
  const value = String(text || '').trim().toLowerCase();
  // `\b` does not work after Tamil letters, so the end of the word is spelled out.
  if (/^(stop|stopall|unsubscribe|cancel|end|quit|நிறுத்தவும்|நிறுத்து|vendam|venda)(?=$|[\s.!])/.test(value)) return 'stop';
  if (/^(start|unstop|subscribe|தொடங்கு)(?=$|[\s.!])/.test(value)) return 'start';
  return null;
}
