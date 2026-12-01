/**
 * Language behaviour for the realtime voice IVR.
 *
 * The realtime model hears and speaks many languages natively, so multilingual
 * support is mostly a matter of instructions: answer in the caller's language,
 * follow them when they switch, and mirror code-mixed speech (e.g. Tamil with
 * English words — "Tanglish") instead of forcing a formal register.
 *
 * A domain configures:
 *   - defaultLanguage     the language of the opening greeting
 *   - supportedLanguages  "English, Tamil"; empty means any language
 */

/** ISO-639-1 codes for the languages we expect callers to use. */
const LANGUAGE_CODES: Record<string, string> = {
  english: 'en',
  tamil: 'ta',
  hindi: 'hi',
  telugu: 'te',
  kannada: 'kn',
  malayalam: 'ml',
  marathi: 'mr',
  bengali: 'bn',
  gujarati: 'gu',
  punjabi: 'pa',
  urdu: 'ur',
  arabic: 'ar',
  french: 'fr',
  spanish: 'es',
  german: 'de',
};

export function parseLanguages(value?: string | null): string[] {
  return [
    ...new Set(
      String(value ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

export function languageCode(language: string): string | undefined {
  return LANGUAGE_CODES[language.trim().toLowerCase()];
}

/**
 * Transcription language hint. Only a single-language domain gets one: with a
 * hint the transcriber stops detecting the language, which would break
 * callers who switch or mix languages.
 */
export function transcriptionLanguageHint(supported: string[]): string | undefined {
  return supported.length === 1 ? languageCode(supported[0]) : undefined;
}

/**
 * The language replies use until the caller clearly speaks another one:
 * English whenever the line supports English (or any language), otherwise
 * the domain's default language.
 */
export function defaultReplyLanguage(defaultLanguage: string, supported: string[]): string {
  const englishOk = supported.length === 0 || supported.some((item) => item.toLowerCase() === 'english');
  return englishOk ? 'English' : defaultLanguage || supported[0] || 'English';
}

/** Instruction block describing which language to speak and how. */
export function buildLanguageInstructions(defaultLanguage: string, supported: string[]): string {
  const fallbackLanguage = defaultLanguage || supported[0] || 'English';
  const lines: string[] = [];

  const englishLine = supported.length > 0 && supported.some((item) => item.toLowerCase() === 'english');
  if (englishLine) {
    // English-first line (e.g. "English, Tamil"): English unless the caller really speaks another language.
    const others = supported.filter((item) => item.toLowerCase() !== 'english');
    const list = supported.join(', ');
    lines.push(`This line supports these languages: ${list}.`, 'Reply in English by default.');
    if (others.length) {
      lines.push(
        `Switch to ${others.join(' or ')} only when the caller actually speaks it — full sentences, or that language mixed with English words.`,
        'An Indian accent, a Tamil name or place, a single unclear word, or background noise is NOT a reason to switch: stay in English. When in doubt, use English.',
        `Once the caller is speaking ${others.join(' or ')}, keep replying in it until they speak English again.`,
      );
    }
    lines.push(
      `If the caller uses a language outside this list, say briefly in English that you can help in ${list}.`,
      'If you did not hear the caller clearly, ask them to repeat; do not guess what they said.',
    );
  } else if (supported.length === 0) {
    lines.push(
      'Callers may speak any language.',
      'Always reply in the language the caller is using, and switch whenever they switch.',
      `Until the caller has spoken, use ${fallbackLanguage}.`,
    );
  } else {
    const list = supported.join(', ');
    lines.push(
      `This line supports these languages: ${list}.`,
      'Always reply in the language the caller is using, and switch whenever they switch.',
      `Until the caller has spoken, use ${fallbackLanguage}.`,
      `If the caller uses a language outside this list, say briefly that you can help in ${list}, then continue in ${fallbackLanguage}.`,
    );
  }

  lines.push(
    "Decide the reply language from the caller's words only — not from their accent, their name, or the greeting.",
    'A caller with an Indian accent who speaks English must get English. Switch to another language only when the caller actually speaks it.',
    'Many callers mix languages in one sentence. Mirror their mix: if they speak Tamil with English words, answer in the same everyday mix rather than switching fully to one language.',
    'Keep common English words that callers themselves use in English (for example appointment, doctor, scan, report, bill, OK).',
    'Keep names of people, doctors, departments and places exactly as they are.',
    "Say dates, times and amounts naturally in the caller's language. Read phone numbers, patient IDs and codes digit by digit.",
  );

  const tamil = supported.length === 0 || supported.some((item) => item.toLowerCase() === 'tamil');
  if (tamil) {
    lines.push(
      'When speaking Tamil, use natural spoken Tamil (பேச்சுத் தமிழ்) as people talk on the phone, not formal written Tamil.',
    );
  }

  return lines.join(' ');
}

/**
 * Last line of the session instructions. Later instructions (tool rules,
 * Tamil examples) otherwise pull the model into replying in Tamil to an
 * English caller.
 */
export function languageReminder(): string {
  return 'Final rule: follow the reply-language rule above. Examples, names, Tamil words in these instructions and tool results never change the reply language.';
}

/**
 * Appended to the session instructions for the current call and refreshed
 * (session.update) whenever CallLanguageState changes.
 */
export function replyLanguageDirective(language: string): string {
  return language.toLowerCase() === 'english'
    ? 'Current reply language for this caller: English. Keep replying in English unless the caller speaks Tamil sentences.'
    : `Current reply language for this caller: ${language}. The caller is speaking ${language}: reply in natural spoken ${language}, keeping English words they use. Go back to English only when they speak English.`;
}

/** Instruction for the assistant's first spoken turn. */
export function buildGreetingInstruction(
  welcomeMessage: string,
  defaultLanguage: string,
  supported: string[],
): string {
  const greetingLanguage = defaultLanguage || supported[0] || 'English';
  const others = supported.filter((item) => item.toLowerCase() !== greetingLanguage.toLowerCase());

  const base = `Greet the caller by saying this welcome message in ${greetingLanguage}, translating it if it is written in another language: "${welcomeMessage}"`;

  if (supported.length === 0) {
    return `${base} Then add one short sentence saying they can talk in whichever language they are comfortable with. Say nothing else.`;
  }
  if (others.length === 0) {
    return `${base} Say nothing else.`;
  }
  // Said in the greeting language: an invitation spoken in Tamil made the
  // model carry on in Tamil with English callers.
  return `${base} Then add one short sentence in ${greetingLanguage} saying the caller can also speak ${others.join(' or ')}. Say nothing else.`;
}

const ENGLISH_COMMON = new Set(
  (
    'i me my we you your he she it they is are was am be do does did have has had want need would like can could ' +
    'will should please yes no not okay ok thanks thank hi hello bye the a an to of in on at for with and or but ' +
    'what which who when where how this that there any some book booking appointment doctor slot time tomorrow ' +
    'today morning evening fine sure name number mobile phone cancel change reschedule report bill help sorry'
  ).split(' '),
);

/**
 * English words as the transcriber writes them in Tamil script. Indian
 * English is often transcribed this way ("யஸ் ப்ளீஸ் புக் இட்" = "yes please
 * book it"); such a line is English, not Tamil. Tanglish loanwords (டாக்டர்,
 * அப்பாயின்ட்மென்ட்) are here too: they do not make a sentence Tamil on their
 * own — the Tamil words around them do.
 */
const ENGLISH_IN_TAMIL_SCRIPT = new Set(
  (
    'யஸ் எஸ் நோ ஓகே ஓக்கே ப்ளீஸ் ப்லீஸ் பிளீஸ் புக் புக்கிங் அப்பாயின்ட்மென்ட் அப்பாய்ன்ட்மென்ட் அப்பாயிண்ட்மெண்ட் ' +
    'அப்பாயின்மென்ட் டாக்டர் டாக்டர்ஸ் டைம் ஐ ஐம் வான்ட் வாண்ட் நீட் டு தி ஃபார் பார் வித் மை யூ யுவர் கேன் கேன்ட் ' +
    'ஹெல்லோ ஹலோ ஹாய் தேங்க் தேங்க்ஸ் தேங்க்யூ தேங்க்யு சாரி ரிப்போர்ட் ரிப்போர்ட்ஸ் பில் ஸ்கேன் டெஸ்ட் மார்னிங் ' +
    'ஈவினிங் டுமாரோ டுடே கேன்சல் சேஞ்ச் ரீஷெட்யூல் நேம் நம்பர் ஃபோன் போன் மொபைல் ஸ்லாட் ஒன் டூ த்ரீ இட் இஸ் ஆர் ' +
    'வாட் வேர் வென் ஹவ் ஹௌ கார்டியாலஜி டிபார்ட்மென்ட் ஹாஸ்பிடல் ஹாஸ்பிட்டல் அண்ட் ஆஃப் ஆன் இன் அட் திஸ் தட் ' +
    'ப்ளட் லேப் ரிசல்ட் கன்ஃபர்ம் சூர் ஃபைன் குட் டே ஹெல்ப் ஸ்பீக் டாக் இங்கிலீஷ் ஆஸ் வுட் லைக் ஷுட் வில் ஜஸ்ட்'
  ).split(' '),
);

/** Tamil written in Latin letters ("enakku appointment venum"). */
const ROMANIZED_TAMIL = new Set(
  (
    'venum vendam venuma enakku enaku naan naa illa illai irukku iruku irukka irukkanga sollunga solunga pannunga ' +
    'pannanum pannu eppo epdi eppadi enna enga engala yaaru evlo evvalavu sari seri nandri vanakkam vanakam aama aamaa ' +
    'theriyuma theriyala kitta kooda mudiyuma mudiyala paakanum pakkanum paarkanum naalaiku naalaikku naalaikki inniki ' +
    'innaiku ippo appo unga ungaluku ungalukku dhaan thaan konjam romba vandhu varanum pesanum pesalama'
  ).split(' '),
);

const TAMIL_CHAR = /[\u0B80-\u0BFF]/;

/**
 * The language of one caller transcript, when the signal is clear. Returns
 * null when unsure — a single word, noise, or a script the line does not
 * support (usually a transcription slip).
 *
 * Tamil needs real Tamil words: at least two, or one that makes up half the
 * sentence ("டாக்டர் வேணும்"). Tamil-script text made of transliterated English
 * words counts as English. Romanised Tamil counts as Tamil.
 */
export function detectSpokenLanguage(text: string, supported: string[]): string | null {
  const allows = (language: string) =>
    supported.length === 0 || supported.some((item) => item.toLowerCase() === language.toLowerCase());
  const value = String(text || '');

  const tokens = value
    .split(/[\s,.!?;:"'()\-]+/)
    .map((token) => token.trim())
    .filter(Boolean);
  const tamilTokens = tokens.filter((token) => TAMIL_CHAR.test(token));
  if (tamilTokens.length) {
    const native = tamilTokens.filter((token) => !ENGLISH_IN_TAMIL_SCRIPT.has(token)).length;
    if (native >= 2 || (native >= 1 && native / tokens.length >= 0.5)) return allows('Tamil') ? 'Tamil' : null;
    const transliterated = tamilTokens.length - native;
    if (native === 0 && transliterated >= 2 && allows('English')) return 'English';
    return null;
  }
  if ((value.match(/[\u0900-\u097F]/g) || []).length >= 2) return allows('Hindi') ? 'Hindi' : null;

  const words = value.toLowerCase().match(/[a-z']+/g) || [];
  const romanizedTamil = words.filter((word) => ROMANIZED_TAMIL.has(word)).length;
  if (romanizedTamil >= 2 || (romanizedTamil >= 1 && words.length <= 3 && romanizedTamil / words.length >= 0.5)) {
    return allows('Tamil') ? 'Tamil' : null;
  }
  if (words.length < 2) return null;
  const english = words.filter((word) => ENGLISH_COMMON.has(word)).length;
  return english / words.length >= 0.5 && allows('English') ? 'English' : null;
}

/** Number of words in a transcript (any script). */
function wordCount(text: string): number {
  return String(text || '').split(/[\s,.!?;:]+/).filter(Boolean).length;
}

/**
 * Reply language for one call. Starts in the line's default (English when
 * supported). Moves to Tamil on clear Tamil (see detectSpokenLanguage). Moves
 * back to English only on a clear English turn of three or more words, or
 * two shorter clear English turns in a row — so one misheard word cannot flip
 * the call either way.
 */
export class CallLanguageState {
  private language: string;
  private pendingReturn = 0;

  constructor(
    defaultLanguage: string,
    private readonly supported: string[],
  ) {
    this.language = defaultReplyLanguage(defaultLanguage, supported);
  }

  get current(): string {
    return this.language;
  }

  /** Feed a caller transcript; `changed` when the reply language switched. */
  observe(transcript: string): { language: string; changed: boolean } {
    const detected = detectSpokenLanguage(transcript, this.supported);
    if (!detected || detected === this.language) {
      if (detected === this.language) this.pendingReturn = 0;
      return { language: this.language, changed: false };
    }
    if (detected === 'English') {
      this.pendingReturn += 1;
      if (wordCount(transcript) < 3 && this.pendingReturn < 2) return { language: this.language, changed: false };
    }
    this.pendingReturn = 0;
    this.language = detected;
    return { language: detected, changed: true };
  }
}
