import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIST = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist')).href;
const lang = await import(`${DIST}/modules/realtime/language-policy.js`);
const { EscalationDetectorService } = await import(`${DIST}/modules/escalations/escalation-detector.service.js`);
const { buildSessionUpdate } = await import(`${DIST}/modules/realtime/azure-realtime.js`);

// Parsing and transcription hints
assert.deepEqual(lang.parseLanguages('English, Tamil ,English,'), ['English', 'Tamil']);
assert.deepEqual(lang.parseLanguages(null), []);
assert.equal(lang.transcriptionLanguageHint(['Tamil']), 'ta');
assert.equal(lang.transcriptionLanguageHint(['English', 'Tamil']), undefined, 'multi-language must auto-detect');
assert.equal(lang.transcriptionLanguageHint([]), undefined);
console.log('OK language parsing and transcription hint');

// Instructions
const both = lang.buildLanguageInstructions('English', ['English', 'Tamil']);
assert.match(both, /English, Tamil/);
assert.match(both, /Reply in English by default\./);
assert.match(both, /Switch to Tamil only when the caller actually speaks it/);
assert.match(both, /Indian accent.* is NOT a reason to switch/);
assert.doesNotMatch(both, /reply in the language the caller is using/i, 'English line: no "follow every turn" rule');
assert.match(both, /Tamil with English words/);
assert.match(both, /பேச்சுத் தமிழ்/);
assert.equal(lang.defaultReplyLanguage('Tamil', ['English', 'Tamil']), 'English', 'English first whenever the line has English');
assert.equal(lang.defaultReplyLanguage('Tamil', ['Tamil']), 'Tamil');
assert.match(lang.replyLanguageDirective('English'), /Keep replying in English unless the caller speaks Tamil/);
assert.match(lang.replyLanguageDirective('Tamil'), /reply in natural spoken Tamil/);
assert.doesNotMatch(lang.languageReminder(), /most recent words/, 'one turn can no longer flip the language');
const any = lang.buildLanguageInstructions('English', []);
assert.match(any, /any language/);
const hindiOnly = lang.buildLanguageInstructions('Hindi', ['Hindi']);
assert.doesNotMatch(hindiOnly, /பேச்சுத் தமிழ்/, 'Tamil register hint only when Tamil is in scope');
console.log('OK language instructions');

// Greeting
const g2 = lang.buildGreetingInstruction('Welcome to City Hospital.', 'English', ['English', 'Tamil']);
assert.match(g2, /in English/);
assert.match(g2, /one short sentence in English saying the caller can also speak Tamil/);
assert.doesNotMatch(g2, /[\u0B80-\u0BFF]/, 'greeting has no Tamil-script sentence (it pulled calls into Tamil)');
assert.match(g2, /Welcome to City Hospital\./);
const g1 = lang.buildGreetingInstruction('Welcome.', 'English', ['English']);
assert.doesNotMatch(g1, /also speak/);
const g0 = lang.buildGreetingInstruction('Welcome.', 'English', []);
assert.match(g0, /whichever language/);
console.log('OK greeting instruction');

// Session update carries the hint only when given
const turn = { threshold: 0.5, silenceDurationMs: 300, prefixPaddingMs: 200 };
const withHint = buildSessionUpdate({ codec: 'pcm16', instructions: 'x', turnDetection: turn, transcriptionLanguage: 'ta' });
assert.equal(withHint.session.audio.input.transcription.language, 'ta');
const noHint = buildSessionUpdate({ codec: 'pcm16', instructions: 'x', turnDetection: turn });
assert.ok(!('language' in noHint.session.audio.input.transcription));
console.log('OK transcription language in session.update');

// Escalation detection across languages
const detector = new EscalationDetectorService();
const calm = { fallbackStreak: 0, turnCount: 1 };
const urgent = [
  'எனக்கு நெஞ்சு வலி இருக்கு',
  'அப்பாவுக்கு மூச்சு விட முடியல',
  'ரத்தம் நிக்கல',
  'enakku nenju vali ah irukku',
  'mere seene me dard hai',
  'मुझे सीने में दर्द है',
  'I have chest pain',
];
for (const text of urgent) {
  const r = detector.evaluate(text, calm);
  assert.equal(r.priority, 'urgent', `should be urgent: ${text}`);
  assert.equal(r.skillGroup, 'emergency');
}
const human = [
  'ஏஜென்ட் கிட்ட பேசணும்',
  'oru aal kitta pesanum',
  'agent kitta pesanum please',
  'मुझे एजेंट से बात करनी है',
  'can I talk to a human',
];
for (const text of human) {
  assert.equal(detector.evaluate(text, calm).matchedRule, 'human_request', `should ask for human: ${text}`);
}
const routine = [
  'ரத்த பரிசோதனை report வந்துடுச்சா',
  'blood test report ready ah',
  'naalaiku cardiology appointment venum',
  'நாளைக்கு டாக்டர் appointment வேணும்',
  'bill evlo aachu',
];
for (const text of routine) {
  assert.equal(detector.evaluate(text, calm).shouldEscalate, false, `should not escalate: ${text}`);
}
assert.equal(detector.isFallbackReply('மன்னிக்கவும், எனக்கு புரியல', 'Sorry, I can only help with appointments.'), true);
assert.equal(detector.isFallbackReply('உங்க appointment confirm ஆயிடுச்சு', 'Sorry, I can only help with appointments.'), false);
console.log('OK multilingual escalation detection (no false positives on routine requests)');

{
  const { detectSpokenLanguage } = await import(`${DIST}/modules/realtime/language-policy.js`);
  const { followUpInstructions } = await import(`${DIST}/modules/realtime/azure-realtime.js`);
  const lines = ['English', 'Tamil'];
  assert.equal(detectSpokenLanguage('I want to book an appointment with Dr. Anita Shah.', lines), 'English');
  assert.equal(detectSpokenLanguage('Yes, please book it.', lines), 'English');
  assert.equal(detectSpokenLanguage('வணக்கம்! என்னென்ன டாக்டர்ஸ் இருக்காங்க?', lines), 'Tamil');
  assert.equal(detectSpokenLanguage('நாளைக்கு appointment வேணும்', lines), 'Tamil', 'Tanglish counts as Tamil');
  assert.equal(detectSpokenLanguage('यस, प्लीज बुक इट.', lines), null, 'a script the line does not support is a transcription slip');
  assert.equal(detectSpokenLanguage('यस, प्लीज बुक इट.', []), 'Hindi');
  assert.equal(detectSpokenLanguage('Sari, Nandri.', lines), 'Tamil', 'romanised Tamil is Tamil');
  assert.equal(detectSpokenLanguage('enakku naalaiku appointment venum', lines), 'Tamil');
  assert.equal(detectSpokenLanguage('hmm', lines), null, 'noise decides nothing');
  // The reported bug: Indian English transcribed in Tamil script.
  assert.equal(detectSpokenLanguage('யஸ், ப்ளீஸ் புக் இட்.', lines), 'English', 'English words in Tamil script are English');
  assert.equal(detectSpokenLanguage('ஐ வான்ட் டு புக் அப்பாயின்ட்மென்ட்', lines), 'English');
  assert.equal(detectSpokenLanguage('டாக்டர்', lines), null, 'one loanword decides nothing');
  assert.equal(detectSpokenLanguage('டாக்டர் வேணும்', lines), 'Tamil', 'Tanglish with a Tamil word is Tamil');
  assert.equal(detectSpokenLanguage('ok', lines), null, 'one word is too little');

  assert.equal(followUpInstructions('BASE', null), undefined, 'unsure: nothing pinned');

  // Per-call state: English first, Tamil only on clear Tamil, back to English only on clear English.
  const { CallLanguageState } = await import(`${DIST}/modules/realtime/language-policy.js`);
  const state = new CallLanguageState('English', lines);
  assert.equal(state.current, 'English');
  assert.deepEqual(state.observe('யஸ் ப்ளீஸ்'), { language: 'English', changed: false }, 'misheard English keeps English');
  assert.deepEqual(state.observe('டாக்டர்'), { language: 'English', changed: false });
  assert.deepEqual(state.observe('hmm'), { language: 'English', changed: false });
  assert.deepEqual(state.observe('எனக்கு நாளைக்கு டாக்டர் பாக்கணும்'), { language: 'Tamil', changed: true });
  assert.deepEqual(state.observe('okay'), { language: 'Tamil', changed: false }, 'one English word does not switch back');
  assert.deepEqual(state.observe('yes please'), { language: 'Tamil', changed: false }, 'short English turn: wait for a second one');
  assert.deepEqual(state.observe('book it'), { language: 'English', changed: true }, 'second English turn in a row switches back');
  assert.deepEqual(state.observe('எனக்கு appointment வேணும்'), { language: 'Tamil', changed: true });
  assert.deepEqual(state.observe('I want to cancel my appointment please'), { language: 'English', changed: true }, 'a clear English sentence switches back at once');
  const tamilOnly = new CallLanguageState('Tamil', ['Tamil']);
  assert.equal(tamilOnly.current, 'Tamil');
  const pinned = followUpInstructions('BASE', 'English').instructions;
  assert.ok(pinned.startsWith('BASE '), 'session instructions are repeated');
  assert.match(pinned, /speaking English\. Reply only in English\./);
  assert.match(followUpInstructions('BASE', 'Tamil').instructions, /Reply only in Tamil, keeping any English words/);
}
console.log('OK caller language detection and tool follow-up pin');
console.log('All multilingual checks passed.');
