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

/*
 * Digits as callers say them. The model is asked for digits, but sometimes
 * passes words through ("nine eight double seven…", "onbadhu ettu…"), which
 * used to be refused as "heard 0 digits" and made the caller repeat.
 */
const DIGIT_WORDS: Record<string, string> = {
  // English
  zero: '0', oh: '0', o: '0', nil: '0', one: '1', two: '2', to: '2', too: '2', three: '3', four: '4', for: '4',
  five: '5', six: '6', seven: '7', eight: '8', nine: '9', niner: '9',
  // Tamil, as transliterated in English letters
  poojyam: '0', pujyam: '0', pujjiyam: '0', poojiyam: '0', saibar: '0', siphar: '0', zeero: '0',
  onnu: '1', ondru: '1', onru: '1', rendu: '2', irandu: '2', randu: '2', moonu: '3', munu: '3', moondru: '3', mundru: '3',
  naalu: '4', nalu: '4', naangu: '4', nangu: '4', anju: '5', aindhu: '5', ainthu: '5', aaru: '6', aru: '6',
  ezhu: '7', elu: '7', yezhu: '7', ettu: '8', yettu: '8', onbadhu: '9', onpathu: '9', ombodhu: '9', onbathu: '9',
  // Tamil script
  'பூஜ்ஜியம்': '0', 'பூஜ்யம்': '0', 'சைபர்': '0', 'ஒன்று': '1', 'ஒண்ணு': '1', 'இரண்டு': '2', 'ரெண்டு': '2',
  'மூன்று': '3', 'மூணு': '3', 'நான்கு': '4', 'நாலு': '4', 'ஐந்து': '5', 'அஞ்சு': '5', 'ஆறு': '6',
  'ஏழு': '7', 'எட்டு': '8', 'ஒன்பது': '9',
};
const REPEAT_WORDS: Record<string, number> = { double: 2, triple: 3, 'டபுள்': 2, 'டிரிபிள்': 3 };
const TAMIL_DIGITS = '௦௧௨௩௪௫௬௭௮௯';

/** Words and Tamil numerals → digits ("double nine eight" → "998"); other text is kept as it is. */
export function spokenToDigits(text: string): string {
  const tokens = String(text)
    .replace(/[௦-௯]/g, (glyph) => String(TAMIL_DIGITS.indexOf(glyph)))
    .toLowerCase()
    .split(/[\s,.;:\-_/]+/)
    .filter(Boolean);
  let out = '';
  let repeat = 1;
  for (const token of tokens) {
    if (REPEAT_WORDS[token]) {
      repeat = REPEAT_WORDS[token];
      continue;
    }
    const digits = DIGIT_WORDS[token] ?? (/^\d+$/.test(token) ? token : '');
    if (!digits) continue;
    // "double 9" repeats the next digit only, not a whole group ("double 98" = "998").
    out += digits[0].repeat(repeat) + digits.slice(1);
    repeat = 1;
  }
  return out;
}

/** The 10 digits as they should be read back to the caller: "9 1 2 3 4, 5 6 7 8 0". */
export function readBackDigits(e164: string): string {
  const last10 = phoneLast10(e164);
  return `${last10.slice(0, 5).split('').join(' ')}, ${last10.slice(5).split('').join(' ')}`;
}

export function normalizeMobile(raw: string | null | undefined, countryCode = defaultCountryCode()): PhoneCheck {
  let text = String(raw ?? '').trim();
  if (!text) return { ok: false, reason: 'No phone number given.' };
  // Spoken words or Tamil numerals: turn them into digits first.
  if (/[a-z஀-௿]/i.test(text)) text = (text.startsWith('+') ? '+' : '') + spokenToDigits(text);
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
