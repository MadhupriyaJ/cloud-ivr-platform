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

/** Words that stop / restart reminders in an inbound SMS (English, Tamil, Tanglish). */
export function optOutIntent(text: string | null | undefined): 'stop' | 'start' | null {
  const value = String(text || '').trim().toLowerCase();
  // `\b` does not work after Tamil letters, so the end of the word is spelled out.
  if (/^(stop|stopall|unsubscribe|cancel|end|quit|நிறுத்தவும்|நிறுத்து|vendam|venda)(?=$|[\s.!])/.test(value)) return 'stop';
  if (/^(start|unstop|subscribe|தொடங்கு)(?=$|[\s.!])/.test(value)) return 'start';
  return null;
}
