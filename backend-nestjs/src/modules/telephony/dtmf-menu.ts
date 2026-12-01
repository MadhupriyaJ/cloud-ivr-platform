import { PromptLanguage, SayLine, promptLanguages, textLines } from './prompts';

/**
 * Keypad (DTMF) menu: the backup to the voice assistant.
 *
 * - During an AI call, keys work at any time (Twilio sends `dtmf` events on
 *   the media stream): 0 = emergency, 9 = person, others tell the assistant
 *   what the caller wants.
 * - When the AI is not configured, or the number is set to `menu_first`,
 *   Twilio plays the menu with `<Gather>` (keys or a spoken word) first.
 *
 * Configured per phone number in `PhoneNumbers.DtmfMenuJson` (validated
 * here); absent or invalid → DEFAULT_MENU. Every menu always has an
 * emergency option.
 */

export type DtmfActionType = 'emergency' | 'human' | 'intent' | 'repeat';

export type DtmfMenuOption = {
  digit: string;
  action: DtmfActionType;
  /** For `intent`: what the assistant is told, in English (e.g. "appointment booking"). */
  intent?: string;
  /** What the caller hears, per language: "To book an appointment". */
  label: Partial<Record<PromptLanguage, string>>;
  /** Spoken words that select this option (speech fallback), any language. */
  keywords?: string[];
};

export type DtmfMenu = {
  greeting?: Partial<Record<PromptLanguage, string>>;
  options: DtmfMenuOption[];
  /** Seconds to wait for a key after the prompt. */
  timeoutSeconds: number;
  /** Menu repeats before the caller is passed to a person. */
  maxRetries: number;
  /** Accept a spoken word as well as a key. */
  speechFallback: boolean;
};

export type DtmfAction = { type: 'emergency' } | { type: 'human' } | { type: 'repeat' } | { type: 'intent'; intent: string };

export const DEFAULT_MENU: DtmfMenu = {
  greeting: {
    en: 'Welcome to the hospital.',
    ta: 'மருத்துவமனைக்கு வரவேற்கிறோம்.',
  },
  options: [
    {
      digit: '0',
      action: 'emergency',
      label: { en: 'For a medical emergency', ta: 'அவசர மருத்துவ உதவிக்கு' },
      keywords: ['emergency', 'ambulance', 'urgent', 'அவசர', 'அவசரம்', 'ஆம்புலன்ஸ்', 'avasaram', 'avasara'],
    },
    {
      digit: '1',
      action: 'intent',
      intent: 'appointment booking',
      label: { en: 'To book an appointment', ta: 'சந்திப்பு முன்பதிவு செய்ய' },
      keywords: ['book', 'booking', 'appointment', 'doctor', 'முன்பதிவு', 'அப்பாயின்ட்மென்ட்', 'டாக்டர்'],
    },
    {
      digit: '2',
      action: 'intent',
      intent: 'appointment status, change or cancellation',
      label: { en: 'To check, change or cancel an appointment', ta: 'சந்திப்பைச் சரிபார்க்க, மாற்ற அல்லது ரத்து செய்ய' },
      keywords: ['status', 'cancel', 'reschedule', 'change', 'ரத்து', 'மாற்ற'],
    },
    {
      digit: '3',
      action: 'intent',
      intent: 'lab report assistance',
      label: { en: 'For lab reports', ta: 'பரிசோதனை அறிக்கைகளுக்கு' },
      keywords: ['lab', 'report', 'test', 'result', 'ரிப்போர்ட்', 'அறிக்கை', 'பரிசோதனை'],
    },
    {
      digit: '9',
      action: 'human',
      label: { en: 'To speak to a staff member', ta: 'ஊழியருடன் பேச' },
      keywords: ['person', 'human', 'agent', 'staff', 'reception', 'operator', 'ஊழியர்', 'ஆள்'],
    },
    {
      digit: '*',
      action: 'repeat',
      label: { en: 'To hear these options again', ta: 'மீண்டும் கேட்க' },
      keywords: ['repeat', 'again', 'மீண்டும்'],
    },
  ],
  timeoutSeconds: 6,
  maxRetries: 2,
  speechFallback: true,
};

const DIGIT = /^[0-9*#]$/;
const ACTIONS: DtmfActionType[] = ['emergency', 'human', 'intent', 'repeat'];

/**
 * Validate a stored menu. Returns the menu, or the list of problems
 * (the admin API rejects those; at call time the default menu is used).
 */
export function parseMenu(json: string | null | undefined): { menu: DtmfMenu; problems: string[] } {
  if (!json || !json.trim()) return { menu: DEFAULT_MENU, problems: [] };
  let raw: any;
  try {
    raw = JSON.parse(json);
  } catch {
    return { menu: DEFAULT_MENU, problems: ['Menu is not valid JSON.'] };
  }
  const problems: string[] = [];
  const options: DtmfMenuOption[] = [];
  const seen = new Set<string>();
  for (const [index, option] of (Array.isArray(raw?.options) ? raw.options : []).entries()) {
    const digit = String(option?.digit ?? '');
    const action = String(option?.action ?? '') as DtmfActionType;
    if (!DIGIT.test(digit)) problems.push(`Option ${index + 1}: digit must be 0-9, * or #.`);
    else if (seen.has(digit)) problems.push(`Option ${index + 1}: digit ${digit} is used twice.`);
    if (!ACTIONS.includes(action)) problems.push(`Option ${index + 1}: action must be one of ${ACTIONS.join(', ')}.`);
    if (action === 'intent' && !String(option?.intent || '').trim()) problems.push(`Option ${index + 1}: intent text is required.`);
    const label = { en: cleanText(option?.label?.en), ta: cleanText(option?.label?.ta) };
    if (!label.en && !label.ta) problems.push(`Option ${index + 1}: a label in English or Tamil is required.`);
    seen.add(digit);
    options.push({
      digit,
      action,
      intent: cleanText(option?.intent) || undefined,
      label,
      keywords: Array.isArray(option?.keywords) ? option.keywords.map((word: unknown) => cleanText(word)).filter(Boolean).slice(0, 20) : [],
    });
  }
  if (!options.length) problems.push('The menu needs at least one option.');
  if (!options.some((option) => option.action === 'emergency')) {
    problems.push('The menu must have an emergency option (usually 0).');
  }
  const timeoutSeconds = Number(raw?.timeoutSeconds ?? DEFAULT_MENU.timeoutSeconds);
  const maxRetries = Number(raw?.maxRetries ?? DEFAULT_MENU.maxRetries);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 3 || timeoutSeconds > 20) problems.push('timeoutSeconds must be 3–20.');
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) problems.push('maxRetries must be 0–5.');

  if (problems.length) return { menu: DEFAULT_MENU, problems };
  return {
    menu: {
      greeting: raw?.greeting ? { en: cleanText(raw.greeting.en), ta: cleanText(raw.greeting.ta) } : undefined,
      options,
      timeoutSeconds,
      maxRetries,
      speechFallback: raw?.speechFallback !== false,
    },
    problems: [],
  };
}

function cleanText(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** Action for a pressed key; unknown keys → null (ignored during an AI call). */
export function dtmfAction(menu: DtmfMenu | undefined, digit: string): DtmfAction | null {
  const option = (menu ?? DEFAULT_MENU).options.find((item) => item.digit === digit);
  if (!option) return null;
  if (option.action === 'intent') return { type: 'intent', intent: option.intent || 'general enquiry' };
  return { type: option.action } as DtmfAction;
}

const SPOKEN_DIGITS: Record<string, string> = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  'பூஜ்யம்': '0', 'ஒன்று': '1', 'ஒண்ணு': '1', 'இரண்டு': '2', 'ரெண்டு': '2', 'மூன்று': '3', 'மூணு': '3', 'ஒன்பது': '9',
  onnu: '1', rendu: '2', moonu: '3', onbadhu: '9',
};

/**
 * Speech fallback: the caller said a word instead of pressing a key.
 * Emergency words always win; then a spoken digit; then option keywords.
 */
export function speechAction(menu: DtmfMenu | undefined, speech: string | null | undefined): { action: DtmfAction; digit: string } | null {
  const text = String(speech || '').toLowerCase().trim();
  if (!text) return null;
  const options = (menu ?? DEFAULT_MENU).options;
  const matches = (option: DtmfMenuOption) => (option.keywords ?? []).some((word) => word && text.includes(word.toLowerCase()));

  const emergency = options.find((option) => option.action === 'emergency' && matches(option));
  if (emergency) return { action: { type: 'emergency' }, digit: emergency.digit };

  for (const [word, digit] of Object.entries(SPOKEN_DIGITS)) {
    if (new RegExp(`(^|\\s)${word}(\\s|$|[.!?])`, 'i').test(text) || text === digit) {
      const action = dtmfAction(menu, digit);
      if (action) return { action, digit };
    }
  }
  if (/^[0-9*#]$/.test(text)) {
    const action = dtmfAction(menu, text);
    if (action) return { action, digit: text };
  }
  const option = options.find(matches);
  if (option) return { action: dtmfAction(menu, option.digit)!, digit: option.digit };
  return null;
}

/** "For a medical emergency, press 0. To book an appointment, press 1. …" per language. */
export function menuPromptLines(menu: DtmfMenu, options: { includeGreeting: boolean; languages?: PromptLanguage[] }): SayLine[] {
  const languages = options.languages ?? promptLanguages();
  const texts: Partial<Record<PromptLanguage, string>> = {};
  for (const language of languages) {
    const parts: string[] = [];
    if (options.includeGreeting && menu.greeting?.[language]) parts.push(menu.greeting[language]!);
    for (const option of menu.options) {
      const label = option.label[language];
      if (!label) continue;
      const key = option.digit === '*' ? (language === 'ta' ? 'நட்சத்திரக் குறி' : 'star') : option.digit === '#' ? (language === 'ta' ? 'ஹேஷ்' : 'hash') : option.digit;
      parts.push(language === 'ta' ? `${label}, ${key} ஐ அழுத்தவும்.` : `${label}, press ${key}.`);
    }
    if (parts.length) texts[language] = parts.join(' ');
  }
  return textLines(texts, languages);
}

export const INVALID_CHOICE = {
  en: 'Sorry, that is not one of the options.',
  ta: 'மன்னிக்கவும், அது தேர்வுகளில் இல்லை.',
};

/** Loads the menu configured for the dialled number, or the default. */
export async function menuForCall(
  telephony: { mappingFor(toNumber: string | null | undefined): Promise<{ dtmfMenuJson?: string | null } | null> },
  toNumber: string | null | undefined,
): Promise<DtmfMenu> {
  const mapping = await telephony.mappingFor(toNumber);
  return parseMenu(mapping?.dtmfMenuJson).menu;
}
