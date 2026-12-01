/**
 * Masking for personal data shown to staff, written to logs and audit
 * records, or stored in transcripts.
 *
 * Masking is a display / minimisation control. It is not encryption and does
 * not by itself make the system DPDP compliant.
 */

/** +919876543210 → +91******3210; 9876543210 → ******3210. */
export function maskPhone(value: string | null | undefined): string {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const digits = text.replace(/\D/g, '');
  if (digits.length < 6) return '*'.repeat(digits.length);
  const last = digits.slice(-4);
  const hasPlus = text.startsWith('+');
  const country = hasPlus && digits.length > 10 ? digits.slice(0, digits.length - 10) : '';
  const hidden = digits.length - last.length - country.length;
  return `${hasPlus ? '+' : ''}${country}${'*'.repeat(hidden)}${last}`;
}

/** PAT-20241105-0012 → PAT-***********0012 (keeps a short prefix and the last 4). */
export function maskIdentifier(value: string | null | undefined): string {
  const text = String(value ?? '').trim();
  if (text.length <= 4) return '*'.repeat(text.length);
  const prefixMatch = /^[A-Za-z]{2,4}-/.exec(text);
  const prefix = prefixMatch ? prefixMatch[0] : '';
  const rest = text.slice(prefix.length);
  return `${prefix}${'*'.repeat(Math.max(0, rest.length - 4))}${rest.slice(-4)}`;
}

/** lakshmi.r@example.com → l******@example.com */
export function maskEmail(value: string | null | undefined): string {
  const text = String(value ?? '').trim();
  const at = text.indexOf('@');
  if (at <= 0) return text ? '***' : '';
  return `${text[0]}${'*'.repeat(Math.max(1, at - 1))}${text.slice(at)}`;
}

/** "Lakshmi Ramesh" → "L. R." */
export function maskName(value: string | null | undefined): string {
  return String(value ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => `${part[0].toUpperCase()}.`)
    .join(' ');
}

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** Six or more digits, optionally separated by spaces, dots or dashes (phones, Aadhaar, OTPs). */
const LONG_NUMBER_PATTERN = /(?<![\w])\+?\d(?:[\s.-]?\d){5,}(?![\w])/g;
/** Dates such as 1990-05-14, 14/05/1990, 14-05-90. */
const DATE_PATTERN = /\b(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})\b/g;

/**
 * Mask phone numbers, long digit runs, emails and dates inside free text
 * (caller transcripts). Numbers spoken as words ("nine eight seven…") are not
 * caught; see docs/AUDIT_AND_DATA_PROTECTION.md.
 */
export function maskSensitiveText(text: string | null | undefined): { text: string; masked: boolean } {
  const input = String(text ?? '');
  let masked = false;
  const output = input
    .replace(EMAIL_PATTERN, (match) => {
      masked = true;
      return maskEmail(match);
    })
    .replace(DATE_PATTERN, () => {
      masked = true;
      return '[date]';
    })
    .replace(LONG_NUMBER_PATTERN, (match) => {
      masked = true;
      const digits = match.replace(/\D/g, '');
      return `${'*'.repeat(Math.max(0, digits.length - 2))}${digits.slice(-2)}`;
    });
  return { text: output, masked };
}

const SECRET_KEYS = /pass(word)?|token|secret|otp|code_hash|authorization|cookie|api[-_]?key|signature/i;
const PHONE_KEYS = /phone|mobile|msisdn|caller(id|identifier)?$|^from$|^to$/i;
const EMAIL_KEYS = /e-?mail/i;
const FREE_TEXT_KEYS = /transcript|summary|message(text)?|notes|reason_for_visit|result/i;

/**
 * Copy of an audit / log metadata object that is safe to store: secrets are
 * dropped, phone numbers and emails masked, free text masked, depth and size
 * capped.
 */
export function sanitizeMetadata(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 4) return '[truncated]';
  if (typeof value === 'string') return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitizeMetadata(item, depth + 1));

  const output: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
    if (SECRET_KEYS.test(key)) continue;
    if (typeof raw === 'string' && PHONE_KEYS.test(key)) output[key] = maskPhone(raw);
    else if (typeof raw === 'string' && EMAIL_KEYS.test(key)) output[key] = maskEmail(raw);
    else if (typeof raw === 'string' && FREE_TEXT_KEYS.test(key)) output[key] = maskSensitiveText(raw).text.slice(0, 500);
    else output[key] = sanitizeMetadata(raw, depth + 1);
  }
  return output;
}
