/**
 * Fixed phone prompts spoken by Twilio (not the AI): used when the AI is
 * unavailable, for emergency routing and for the keypad menu, so they must
 * work with no model at all. Spoken in each language of
 * TELEPHONY_PROMPT_LANGUAGES (default "en,ta"), in that order.
 */

export type PromptLanguage = 'en' | 'ta';
export type SayLine = { text: string; language: string; voice: string };

export const PROMPTS = {
  aiUnavailable: {
    en: 'Sorry, our automated assistant is not available right now. Connecting you to our staff.',
    ta: 'மன்னிக்கவும், எங்கள் தானியங்கி உதவியாளர் இப்போது கிடைக்கவில்லை. உங்களை எங்கள் ஊழியருடன் இணைக்கிறோம்.',
  },
  emergencyConnecting: {
    en: 'Connecting you to our emergency team now. Please stay on the line.',
    ta: 'உங்களை உடனடியாக எங்கள் அவசர சிகிச்சை குழுவுடன் இணைக்கிறோம். தயவுசெய்து இணைப்பில் இருங்கள்.',
  },
  emergencyRetry: {
    en: 'Still connecting you. Please stay on the line.',
    ta: 'இன்னும் இணைக்கிறோம். தயவுசெய்து இணைப்பில் இருங்கள்.',
  },
  emergencyAdvice: {
    en: 'We could not connect you to our staff. Please hang up and call your local emergency number now.',
    ta: 'எங்கள் ஊழியருடன் இணைக்க முடியவில்லை. தயவுசெய்து இப்போதே அழைப்பைத் துண்டித்து அவசர உதவி எண்ணை அழைக்கவும்.',
  },
  connectingAgent: {
    en: 'Connecting you to a staff member. Please hold.',
    ta: 'உங்களை ஒரு ஊழியருடன் இணைக்கிறோம். தயவுசெய்து காத்திருங்கள்.',
  },
  recordingConsent: {
    en: 'We would like to record this call to improve our service. To allow recording, press 1. To continue without recording, press 2.',
    ta: 'எங்கள் சேவையை மேம்படுத்த இந்த அழைப்பைப் பதிவு செய்ய விரும்புகிறோம். பதிவு செய்ய அனுமதிக்க 1 ஐ அழுத்தவும். பதிவு இல்லாமல் தொடர 2 ஐ அழுத்தவும்.',
  },
  recordingAccepted: {
    en: 'Thank you. This call will be recorded.',
    ta: 'நன்றி. இந்த அழைப்பு பதிவு செய்யப்படும்.',
  },
  recordingDeclined: {
    en: 'Thank you. This call will not be recorded.',
    ta: 'நன்றி. இந்த அழைப்பு பதிவு செய்யப்படாது.',
  },
  agentsUnavailable: {
    en: 'All our staff are busy right now. We have noted your call and will call you back. Thank you.',
    ta: 'எங்கள் ஊழியர்கள் அனைவரும் இப்போது பணியில் உள்ளனர். உங்கள் அழைப்பைப் பதிவு செய்துள்ளோம், திரும்ப அழைப்போம். நன்றி.',
  },
} satisfies Record<string, Record<PromptLanguage, string>>;

export type PromptKey = keyof typeof PROMPTS;

/** Env override per prompt and language, e.g. TELEPHONY_PROMPT_EMERGENCYADVICE_EN="... dial 108 ...". */
function override(key: PromptKey, language: PromptLanguage): string | undefined {
  const value = process.env[`TELEPHONY_PROMPT_${key.toUpperCase()}_${language.toUpperCase()}`];
  return value && value.trim() ? value.trim() : undefined;
}

export function promptLanguages(): PromptLanguage[] {
  const configured = (process.env.TELEPHONY_PROMPT_LANGUAGES || 'en,ta')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter((value): value is PromptLanguage => value === 'en' || value === 'ta');
  return configured.length ? [...new Set(configured)] : ['en'];
}

export function voiceFor(language: PromptLanguage): { language: string; voice: string } {
  return language === 'ta'
    ? { language: 'ta-IN', voice: (process.env.TELEPHONY_VOICE_TA || 'Google.ta-IN-Standard-A').trim() }
    : { language: 'en-IN', voice: (process.env.TELEPHONY_VOICE_EN || 'Polly.Aditi').trim() };
}

/** The prompt as one `<Say>` per configured language. */
export function promptLines(key: PromptKey, languages: PromptLanguage[] = promptLanguages()): SayLine[] {
  return languages.map((language) => ({ text: override(key, language) ?? PROMPTS[key][language], ...voiceFor(language) }));
}

/** Lines from free text given per language (keypad menu config). */
export function textLines(texts: Partial<Record<PromptLanguage, string>>, languages: PromptLanguage[] = promptLanguages()): SayLine[] {
  return languages
    .filter((language) => texts[language])
    .map((language) => ({ text: texts[language]!, ...voiceFor(language) }));
}
