/**
 * Phase 5 — call recording with consent.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectStatus, fakeAudit, fakeRepo } from './helpers/fakes.mjs';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const DIST = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const load = (path) => require(`${DIST}/${path}`);

process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-1234567890';
process.env.VALIDATE_TWILIO_SIGNATURE = 'false';
process.env.AZURE_OPENAI_ENDPOINT = 'https://unit.test';
process.env.AZURE_OPENAI_DEPLOYMENT = 'gpt-realtime';
process.env.AZURE_OPENAI_API_KEY = 'k';

const { RecordingsService, speechConsent } = load('modules/telephony/recordings.service.js');
const { TelephonyService } = load('modules/telephony/telephony.service.js');
const { TelephonyController } = load('modules/telephony/telephony.controller.js');
const { EscalationEventsService } = load('modules/escalations/escalation-events.service.js');

const RE1 = 'RE' + 'a'.repeat(32);
const RE2 = 'RE' + 'b'.repeat(32);

/* 1. Spoken consent */
assert.equal(speechConsent('yes please'), 'granted');
assert.equal(speechConsent('ஆம்'), 'granted');
assert.equal(speechConsent('sari'), 'granted');
assert.equal(speechConsent('no'), 'declined');
assert.equal(speechConsent('வேண்டாம்'), 'declined');
assert.equal(speechConsent('yes no'), 'declined', 'ambiguous answers do not count as consent');
assert.equal(speechConsent('hmm'), null);
console.log('OK spoken consent parsing (unclear = no consent)');

/* 2. RecordingsService */
function setup() {
  const recordings = fakeRepo('recordingId');
  const calls = fakeRepo('callId');
  const audit = fakeAudit();
  const twilio = {
    started: [],
    deleted: [],
    failDelete: new Set(),
    startRecording: async (sid, url) => (twilio.started.push([sid, url]), { ok: true, recordingSid: RE1 }),
    deleteRecording: async (sid) => (twilio.failDelete.has(sid) ? { ok: false, error: 'Twilio 500' } : (twilio.deleted.push(sid), { ok: true })),
    fetchRecording: async () => new Response('ID3audio', { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
  };
  const purgers = {};
  const service = new RecordingsService(recordings, calls, twilio, audit, { registerPurger: (type, fn) => (purgers[type] = fn) });
  service.onModuleInit();
  return { recordings, calls, audit, twilio, service, purgers };
}

const s = setup();
await s.calls.save({ callSid: 'CA1', fromNumber: '+919876543210', startedAt: new Date(), recordingConsent: null });
assert.deepEqual(await s.service.recordConsent('CA1', 'granted', 'dtmf', 'https://x/status'), { recording: true });
assert.deepEqual(s.twilio.started, [['CA1', 'https://x/status']]);
assert.equal((await s.calls.findOne({ where: { callSid: 'CA1' } })).recordingConsent, 'granted');
assert.equal(s.recordings.all()[0].status, 'in-progress');
await s.service.recordConsent('CA1', 'granted', 'dtmf', 'https://x/status');
assert.equal(s.twilio.started.length, 1, 'repeated webhook does not start a second recording');
assert.equal(s.audit.events[0].action, 'recording.consent');
assert.equal(s.audit.events[0].actor.id, '+91******3210');

await s.calls.save({ callSid: 'CA2', fromNumber: '+919000000000', startedAt: new Date(), recordingConsent: null });
assert.deepEqual(await s.service.recordConsent('CA2', 'declined', 'dtmf', 'https://x/status'), { recording: false });
await s.calls.save({ callSid: 'CA3', startedAt: new Date(), recordingConsent: null });
assert.deepEqual(await s.service.recordConsent('CA3', 'no_response', 'timeout', 'https://x/status'), { recording: false });
assert.equal(s.twilio.started.length, 1, 'no consent, no recording');
console.log('OK consent decision stored; recording only after an explicit yes');

await s.service.onStatus({ callSid: 'CA1', recordingSid: RE1, status: 'completed', durationSeconds: 42, channels: 2 });
await s.service.onStatus({ callSid: 'CA1', recordingSid: RE1, status: 'completed', durationSeconds: 42, channels: 2 });
assert.equal(s.recordings.all().length, 1, 'duplicate callbacks update one row');
assert.equal(s.recordings.all()[0].durationSeconds, 42);
assert.ok(s.recordings.all()[0].completedAt);

// A recording on a call without consent (e.g. started in the console) is deleted.
await s.service.onStatus({ callSid: 'CA2', recordingSid: RE2, status: 'completed', durationSeconds: 5 });
assert.ok(s.twilio.deleted.includes(RE2));
assert.equal(s.recordings.all().find((r) => r.recordingSid === RE2).status, 'deleted');
await s.service.onStatus({ callSid: 'CA1', recordingSid: 'not-a-sid', status: 'completed' });
assert.equal(s.recordings.all().length, 2, 'malformed recording ids ignored');
console.log('OK status callbacks: idempotent, unconsented recordings removed');

const list = await s.service.list();
assert.equal(list.length, 1, 'deleted recordings not listed');
assert.equal(list[0].fromNumber, '+91******3210', 'caller masked in the list');

const id = s.recordings.all().find((r) => r.recordingSid === RE1).recordingId;
const media = await s.service.media(id, 'play');
assert.equal(media.contentType, 'audio/mpeg');
assert.ok(s.audit.events.some((e) => e.action === 'recording.play' && e.resourceId === id));
await s.service.media(id, 'download');
assert.ok(s.audit.events.some((e) => e.action === 'recording.download'));
await s.recordings.save({ recordingId: 'r-progress', callSid: 'CA1', recordingSid: 'RE' + 'c'.repeat(32), status: 'in-progress', deletedAt: null, createdAt: new Date() });
await expectStatus(s.service.media('r-progress', 'play'), 404, 'not ready');
console.log('OK playback/download audited, unfinished recordings refused');

s.twilio.failDelete.add(RE1);
await expectStatus(s.service.delete(id, 'admin@h.in'), 503, 'Twilio delete failed');
assert.equal((await s.recordings.findOne({ where: { recordingId: id } })).deletedAt, null, 'row kept when Twilio still has the audio');
s.twilio.failDelete.clear();
await s.service.delete(id, 'admin@h.in');
assert.ok((await s.recordings.findOne({ where: { recordingId: id } })).deletedAt);
assert.ok(s.audit.events.some((e) => e.action === 'recording.delete' && e.outcome === 'success'));
await expectStatus(s.service.media(id, 'play'), 404, 'deleted recording cannot be played');
console.log('OK deletion at Twilio first, audited');

const r = setup();
const old = new Date(Date.now() - 100 * 86_400_000);
await r.recordings.save({ recordingSid: 'RE' + '1'.repeat(32), callSid: 'X', status: 'completed', deletedAt: null, createdAt: old });
await r.recordings.save({ recordingSid: 'RE' + '2'.repeat(32), callSid: 'X', status: 'completed', deletedAt: null, createdAt: old });
await r.recordings.save({ recordingSid: 'RE' + '3'.repeat(32), callSid: 'X', status: 'completed', deletedAt: null, createdAt: new Date() });
r.twilio.failDelete.add('RE' + '2'.repeat(32));
assert.equal(await r.purgers.call_recordings(new Date(Date.now() - 90 * 86_400_000)), 1);
assert.equal(r.recordings.all().filter((row) => row.deletedAt).length, 1, 'failed Twilio delete is retried next run');
console.log('OK retention purge for recordings');

/* 3. Call flow: consent question before the assistant */
const phoneNumbers = fakeRepo('phoneNumberId');
const callSessions = fakeRepo('callId');
const telephony = new TelephonyService(phoneNumbers, callSessions, { publicBaseUrl: () => 'https://ivr.test', callerId: '' }, { getByCode: async () => ({ domainCode: 'hospital', domainId: 'd1' }), getById: async () => ({ domainCode: 'hospital' }) }, {}, new EscalationEventsService(), fakeAudit());
const flow = setup();
const recordingsForFlow = new RecordingsService(flow.recordings, callSessions, flow.twilio, flow.audit);
const controller = new TelephonyController(telephony, { signatureValidationEnabled: false, publicBaseUrl: () => 'https://ivr.test', callerId: '' }, {}, recordingsForFlow);
const request = { headers: {}, protocol: 'https', get: () => 'ivr.test', originalUrl: '/x' };
await phoneNumbers.save({ phoneNumber: '+914400000000', domainId: 'd1', isActive: true, recordingMode: 'consent_required', emergencyNumber: '+914411111111' });

let xml = await controller.incomingCall(request, { CallSid: 'CF1', To: '+914400000000', From: '+919876543210' });
assert.match(xml, /To allow recording, press 1/, 'consent question first');
assert.match(xml, /recording-consent/);
assert.doesNotMatch(xml, /<Stream/, 'no AI and no recording before the answer');

xml = await controller.recordingConsent(request, undefined, { CallSid: 'CF1', To: '+914400000000', Digits: '1' });
assert.match(xml, /This call will be recorded/);
assert.match(xml, /voice\/continue/);
assert.equal(flow.twilio.started.at(-1)[0], 'CF1');
assert.match(flow.twilio.started.at(-1)[1], /\/api\/telephony\/recording\/status$/);

xml = await controller.continueCall(request, { CallSid: 'CF1', To: '+914400000000', From: '+919876543210' });
assert.match(xml, /<Stream /, 'after consent the assistant answers');
xml = await controller.incomingCall(request, { CallSid: 'CF1', To: '+914400000000', From: '+919876543210' });
assert.match(xml, /<Stream /, 'consent is not asked twice for the same call');

await controller.incomingCall(request, { CallSid: 'CF2', To: '+914400000000', From: '+919876543210' });
const startedBefore = flow.twilio.started.length;
xml = await controller.recordingConsent(request, '1', { CallSid: 'CF2', To: '+914400000000' });
assert.match(xml, /will not be recorded/, 'silence = not recorded');
assert.equal(flow.twilio.started.length, startedBefore);
assert.equal((await callSessions.findOne({ where: { callSid: 'CF2' } })).recordingConsent, 'no_response');

await controller.incomingCall(request, { CallSid: 'CF3', To: '+914400000000', From: '+919876543210' });
xml = await controller.recordingConsent(request, undefined, { CallSid: 'CF3', To: '+914400000000', Digits: '0' });
assert.match(xml, /<Number>\+914411111111<\/Number>/, '0 is still the emergency key');

await controller.recordingStatus(request, { CallSid: 'CF1', RecordingSid: RE1, RecordingStatus: 'completed', RecordingDuration: '30', RecordingChannels: '2' });
assert.equal(flow.recordings.all().find((row) => row.recordingSid === RE1).status, 'completed');
console.log('OK call flow: consent question, explicit yes, silence, emergency key, status callback');

console.log('\nAll call recording checks passed.');
