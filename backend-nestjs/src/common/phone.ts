/**
 * One format for every stored phone number: E.164 (+919876543210).
 *
 * Indian mobiles are checked strictly (10 digits starting 6–9, with an
 * optional 0 / 91 / +91 prefix) because a misheard digit otherwise creates a
 * second patient record and sends SMS to a stranger. Numbers written with
 * another country code (+44…, from caller ID) are accepted as E.164.
 */

export type PhoneCheck =
  | { ok: true; e164: string; last10: string }
  | { ok: false; reason: string };

export function defaultCountryCode(): string {
  const value = (process.env.SMS_DEFAULT_COUNTRY_CODE || '+91').trim();
  return /^\+\d{1,3}$/.test(value) ? value : '+91';
}

export function normalizeMobile(raw: string | null | undefined, countryCode = defaultCountryCode()): PhoneCheck {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, reason: 'No phone number given.' };
  const digits = text.replace(/\D/g, '');
  const country = countryCode.replace('+', '');

  // Explicit international number for another country (caller ID).
  if (text.startsWith('+') && !digits.startsWith(country)) {
    return digits.length >= 8 && digits.length <= 15
      ? { ok: true, e164: `+${digits}`, last10: digits.slice(-10) }
      : { ok: false, reason: 'That is not a valid international number.' };
  }

  let national = digits;
  if (national.length === country.length + 10 && national.startsWith(country)) national = national.slice(country.length);
  else if (national.length === 11 && national.startsWith('0')) national = national.slice(1);

  if (national.length !== 10) {
    return { ok: false, reason: `A mobile number has 10 digits; heard ${national.length}.` };
  }
  if (country === '91' && !/^[6-9]/.test(national)) {
    return { ok: false, reason: 'Indian mobile numbers start with 6, 7, 8 or 9.' };
  }
  return { ok: true, e164: `${countryCode}${national}`, last10: national };
}

/** Last 10 digits, for matching numbers stored in older, mixed formats. */
export function phoneLast10(raw: string | null | undefined): string {
  return String(raw ?? '').replace(/\D/g, '').slice(-10);
}

/**
 * Key that treats "Dr. D. Paul Vincent", "Dr Paul Vincent" and
 * "Paul Vincent D" as the same name: the full words (3+ letters) sorted,
 * plus the set of initials kept separately.
 */
export function doctorNameKey(name: string): { words: string; initials: string } {
  const bare = String(name || '')
    .replace(/^\s*(dr|doctor)\.?\s+/i, '')
    .replace(/\./g, ' ')
    .toLowerCase();
  const tokens = bare.split(/[^a-z]+/).filter(Boolean);
  const words: string[] = [];
  const initials: string[] = [];
  for (const token of tokens) {
    if (token.length <= 2) initials.push(...token.split(''));
    else words.push(token);
  }
  return { words: [...words].sort().join(' '), initials: [...new Set(initials)].sort().join('') };
}

/**
 * Same doctor? Same full words and either the same initials, or one side has
 * none ("Dr. Paul Vincent" vs "Dr. D. Paul Vincent").
 */
export function sameDoctorName(a: string, b: string): 'same' | 'compatible' | 'different' {
  const left = doctorNameKey(a);
  const right = doctorNameKey(b);
  if (!left.words || left.words !== right.words) return 'different';
  if (left.initials === right.initials) return 'same';
  if (!left.initials || !right.initials) return 'compatible';
  return 'different';
}
