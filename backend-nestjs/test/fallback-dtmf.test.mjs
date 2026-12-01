/**
 * Phase 3 (AI failure + emergency fallback) and Phase 4 (DTMF backup).
 * The bridge is exercised against a local fake Azure realtime websocket.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeAudit, fakeRepo } from './helpers/fakes.mjs';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const DIST = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const load = (path) => require(`${DIST}/${path}`);
const { WebSocketServer } = require('ws');

process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-1234567890';
process.env.VALIDATE_TWILIO_SIGNATURE = 'false';
process.env.TELEPHONY_PROMPT_LANGUAGES = 'en,ta';
delete process.env.TELEPHONY_FALLBACK_AGENT_NUMBER;

const twiml = load('modules/telephony/twiml.js');
const policy = load('modules/telephony/fallback-policy.js');
const dtmf = load('modules/telephony/dtmf-menu.js');
const azure = load('modules/realtime/azure-realtime.js');
const { TelephonyService, normalizeNumber } = load('modules/telephony/telephony.service.js');
const { TelephonyController } = load('modules/telephony/telephony.controller.js');
const { TelephonyBridgeService } = load('modules/telephony/telephony-bridge.service.js');
const { EscalationEventsService } = load('modules/escalations/escalation-events.service.js');
const { EscalationDetectorService } = load('modules/escalations/escalation-detector.service.js');
const { issueStreamToken } = load('modules/telephony/stream-token.js');

/* 1. TwiML: fallback redirect, multi-language prompts, gather */
const connect = twiml.connectStreamTwiml({ streamUrl: 'wss://x/telephony/media', parameters: {}, fallbackUrl: 'https://x/api/telephony/voice/fallback' });
assert.match(connect, /<\/Connect>\s*<Redirect method="POST">https:\/\/x\/api\/telephony\/voice\/fallback<\/Redirect>/, 'redirect follows the stream');
const gather = twiml.gatherTwiml({ lines: [{ text: 'Press 1', language: 'en-IN', voice: 'Polly.Aditi' }], actionUrl: 'https://x/a', timeoutUrl: 'https://x/t', speech: { language: 'en-IN', hints: 'book' } });
assert.match(gather, /<Gather input="dtmf speech" numDigits="1" timeout="6" action="https:\/\/x\/a"/);
assert.match(gather, /<Say language="en-IN" voice="Polly.Aditi">Press 1<\/Say>/);
assert.match(gather, /<\/Gather>\s*<Redirect method="POST">https:\/\/x\/t<\/Redirect>/, 'no input falls through to the timeout handler');
console.log('OK TwiML: fallback redirect, multi-language say, gather');

/* 2. Fallback policy */
const resultUrl = (n) => `https://x/r?attempt=${n}`;
const emergencyFirst = policy.fallbackTwiml({ kind: 'emergency', attempt: 0, chain: ['+911111111111', '+912222222222'], resultUrl });
assert.match(emergencyFirst, /<Number>\+911111111111<\/Number>/);
assert.match(emergencyFirst, /emergency team/);
assert.match(emergencyFirst, /language="ta-IN"/, 'Tamil prompt included');
assert.match(emergencyFirst, /action="https:\/\/x\/r\?attempt=1"/);
assert.match(policy.fallbackTwiml({ kind: 'emergency', attempt: 1, chain: ['+911111111111', '+912222222222'], resultUrl }), /<Number>\+912222222222<\/Number>/);
const exhausted = policy.fallbackTwiml({ kind: 'emergency', attempt: 2, chain: ['+911111111111', '+912222222222'], resultUrl });
assert.match(exhausted, /local emergency number/, 'emergency caller is told what to do');
assert.equal((exhausted.match(/local emergency number/g) || []).length, 2, 'advice repeated');
assert.match(exhausted, /<Hangup \/>/);
assert.match(policy.fallbackTwiml({ kind: 'emergency', attempt: 0, chain: [], resultUrl }), /local emergency number/, 'no numbers: still never silent');
assert.match(policy.fallbackTwiml({ kind: 'backup', attempt: 0, chain: [], resultUrl }), /call you back/);
assert.match(policy.fallbackTwiml({ kind: 'backup', attempt: 0, chain: ['+913333333333'], resultUrl }), /assistant is not available/);
assert.deepEqual(policy.buildChain(['+91 99999 00000', null, '+919999900000', '', '+918888800000'], normalizeNumber), ['+919999900000', '+918888800000']);
assert.deepEqual(policy.classifyHandshakeFailure(401), { reason: 'ai_auth_failed', retry: false });
assert.deepEqual(policy.classifyHandshakeFailure(404), { reason: 'ai_not_configured', retry: false });
assert.deepEqual(policy.classifyHandshakeFailure(503), { reason: 'ai_unavailable', retry: true });
assert.deepEqual(policy.classifyHandshakeFailure(undefined, 'ECONNRESET'), { reason: 'ai_unavailable', retry: true });
assert.equal(policy.dialAnswered('completed'), true);
assert.equal(policy.dialAnswered('no-answer'), false);
console.log('OK fallback policy: emergency chain, never silent, backup, retry classification');

/* 3. DTMF menu parsing and matching */
assert.equal(dtmf.parseMenu(null).menu, dtmf.DEFAULT_MENU);
assert.deepEqual(dtmf.dtmfAction(undefined, '0'), { type: 'emergency' });
assert.deepEqual(dtmf.dtmfAction(undefined, '1'), { type: 'intent', intent: 'appointment booking' });
assert.deepEqual(dtmf.dtmfAction(undefined, '9'), { type: 'human' });
assert.equal(dtmf.dtmfAction(undefined, '7'), null);
assert.deepEqual(dtmf.speechAction(undefined, 'emergency please').action, { type: 'emergency' });
assert.deepEqual(dtmf.speechAction(undefined, 'அவசரம்').action, { type: 'emergency' });
assert.equal(dtmf.speechAction(undefined, 'one').digit, '1');
assert.equal(dtmf.speechAction(undefined, 'I want my lab report').digit, '3');
assert.equal(dtmf.speechAction(undefined, 'hmm'), null);
const noEmergency = dtmf.parseMenu(JSON.stringify({ options: [{ digit: '1', action: 'intent', intent: 'x', label: { en: 'X' } }] }));
assert.ok(noEmergency.problems.some((p) => /emergency/.test(p)), 'a menu without emergency is rejected');
assert.ok(dtmf.parseMenu('{bad').problems.length);
assert.ok(dtmf.parseMenu(JSON.stringify({ options: [{ digit: '0', action: 'emergency', label: { en: 'E' } }, { digit: '0', action: 'human', label: { en: 'H' } }] })).problems.some((p) => /twice/.test(p)));
const custom = dtmf.parseMenu(JSON.stringify({ options: [{ digit: '0', action: 'emergency', label: { en: 'Emergency', ta: 'அவசரம்' } }, { digit: '5', action: 'intent', intent: 'pharmacy', label: { en: 'Pharmacy' } }], timeoutSeconds: 8, maxRetries: 1 }));
assert.deepEqual(custom.problems, []);
assert.equal(custom.menu.timeoutSeconds, 8);
const promptText = dtmf.menuPromptLines(dtmf.DEFAULT_MENU, { includeGreeting: true }).map((line) => line.text).join(' ');
assert.match(promptText, /medical emergency, press 0/);
assert.match(promptText, /0 ஐ அழுத்தவும்/);
console.log('OK DTMF menu: defaults, validation, speech fallback, prompts');

/* 4. TelephonyService: emergency / fallback state, chains, transfer suppression */
function telephonySetup() {
  const phoneNumbers = fakeRepo('phoneNumberId');
  const callSessions = fakeRepo('callId');
  const events = new EscalationEventsService();
  const redirects = [];
  const twilio = { publicBaseUrl: () => 'https://ivr.test', redirectCall: async (sid, url) => (redirects.push([sid, url]), true), callerId: '' };
  const service = new TelephonyService(phoneNumbers, callSessions, twilio, { getByCode: async () => ({ domainCode: 'hospital', domainId: 'd1' }), getById: async () => ({ domainCode: 'hospital' }) }, { getById: async () => ({ phoneNumber: '+917777777777' }) }, events, fakeAudit());
  service.onModuleInit();
  return { service, phoneNumbers, callSessions, events, redirects };
}
const tel = telephonySetup();
await tel.callSessions.save({ callSid: 'CA1', callStatus: 'in-progress', startedAt: new Date(), isEmergency: false, fallbackReason: null });
await tel.phoneNumbers.save({ phoneNumber: '+914400000000', domainId: 'd1', emergencyNumber: '+914411111111', escalationNumber: '+914422222222', isActive: true });
process.env.TELEPHONY_EMERGENCY_NUMBER = '+914433333333';
assert.deepEqual(await tel.service.emergencyChain('+91 44 0000 0000'), ['+914411111111', '+914433333333', '+914422222222']);
assert.deepEqual(await tel.service.backupChain('+914400000000'), ['+914422222222']);
assert.equal(await tel.service.markEmergency('CA1', 'chest pain'), true);
assert.equal(await tel.service.markEmergency('CA1', 'again'), false, 'idempotent');
assert.equal((await tel.callSessions.findOne({ where: { callSid: 'CA1' } })).isEmergency, true, 'persisted');
await tel.service.markFallback('CA1', 'ai_disconnected');
assert.deepEqual(await tel.service.fallbackStateOf('CA1'), { emergency: true, reason: 'chest pain' }, 'first reason wins');
tel.events.publish({ type: 'escalation.assigned', escalation: { callSid: 'CA1', escalationId: 'e1' } });
await new Promise((r) => setTimeout(r, 20));
assert.equal(tel.redirects.length, 0, 'an emergency call is not pulled to an agent');
await tel.callSessions.save({ callSid: 'CA2', callStatus: 'in-progress', startedAt: new Date(), isEmergency: true, fallbackReason: 'x' });
const fresh = telephonySetup();
await fresh.callSessions.save({ callSid: 'CA2', isEmergency: true, fallbackReason: 'from-db' });
assert.deepEqual(await fresh.service.fallbackStateOf('CA2'), { emergency: true, reason: 'from-db' }, 'falls back to the call log');
console.log('OK telephony fallback state: emergency flag, chains, no agent transfer during emergency');

/* 5. Controller: fallback webhook and keypad menu */
function controllerSetup() {
  const t = telephonySetup();
  const twilio = { signatureValidationEnabled: false, publicBaseUrl: () => 'https://ivr.test', callerId: '+914400000000' };
  const controller = new TelephonyController(t.service, twilio, {});
  const request = (url) => ({ headers: {}, protocol: 'https', get: () => 'ivr.test', originalUrl: url });
  return { ...t, controller, request };
}
const c = controllerSetup();
await c.phoneNumbers.save({ phoneNumber: '+914400000000', domainId: 'd1', emergencyNumber: '+914411111111', escalationNumber: '+914422222222', isActive: true });
await c.callSessions.save({ callSid: 'CA9', startedAt: new Date() });

let xml = await c.controller.aiFallback(c.request('/api/telephony/voice/fallback'), { CallSid: 'CA9', To: '+914400000000' });
assert.match(xml, /assistant is not available/);
assert.match(xml, /<Number>\+914422222222<\/Number>/, 'AI failure → human backup');
assert.equal((await c.service.fallbackStateOf('CA9')).reason, 'stream_ended_unexpectedly');

await c.service.markEmergency('CA10', 'chest pain');
xml = await c.controller.aiFallback(c.request('/api/telephony/voice/fallback'), { CallSid: 'CA10', To: '+914400000000' });
assert.match(xml, /<Number>\+914411111111<\/Number>/, 'emergency → emergency number first');
assert.match(xml, /kind=emergency&amp;attempt=1/);
xml = await c.controller.aiFallbackResult(c.request('/x'), 'emergency', '1', { CallSid: 'CA10', To: '+914400000000', DialCallStatus: 'no-answer' });
assert.match(xml, /<Number>\+914433333333<\/Number>/, 'no answer → next emergency number');
xml = await c.controller.aiFallbackResult(c.request('/x'), 'emergency', '1', { CallSid: 'CA10', DialCallStatus: 'completed' });
assert.match(xml, /<Hangup\/>/);

// keypad
process.env.AZURE_OPENAI_ENDPOINT = 'https://unit.test';
process.env.AZURE_OPENAI_DEPLOYMENT = 'gpt-realtime';
process.env.AZURE_OPENAI_API_KEY = 'k';
xml = await c.controller.menuSelection(c.request('/m'), '0', { CallSid: 'CA11', To: '+914400000000', From: '+919876543210', Digits: '0' });
assert.match(xml, /<Number>\+914411111111<\/Number>/, 'press 0 → emergency dial, no AI');
assert.equal((await c.service.fallbackStateOf('CA11')).emergency, true);
xml = await c.controller.menuSelection(c.request('/m'), '0', { CallSid: 'CA12', To: '+914400000000', From: '+919876543210', Digits: '1' });
assert.match(xml, /<Stream url="wss:\/\/ivr.test\/telephony\/media">/, 'press 1 → AI with the chosen intent');
assert.match(xml, /name="menuIntent" value="appointment booking"/);
assert.match(xml, /name="streamToken"/);
xml = await c.controller.menuSelection(c.request('/m'), '0', { CallSid: 'CA13', To: '+914400000000', Digits: '9' });
assert.match(xml, /Connecting you to a staff member/);
assert.match(xml, /<Number>\+914422222222<\/Number>/);
xml = await c.controller.menuSelection(c.request('/m'), '0', { CallSid: 'CA14', To: '+914400000000', Digits: '7' });
assert.match(xml, /not one of the options/, 'invalid key → message and menu again');
assert.match(xml, /retry=1/);
xml = await c.controller.menuSelection(c.request('/m'), '2', { CallSid: 'CA14', To: '+914400000000', Digits: '7' });
assert.match(xml, /<Number>\+914422222222<\/Number>/, 'after max retries → a person');
xml = await c.controller.menuTimeout(c.request('/m'), '0', { CallSid: 'CA15', To: '+914400000000' });
assert.match(xml, /<Gather/, 'timeout repeats the menu');
xml = await c.controller.menuSelection(c.request('/m'), '0', { CallSid: 'CA16', To: '+914400000000', SpeechResult: 'avasaram' });
assert.match(xml, /<Number>\+914411111111<\/Number>/, 'spoken emergency word → emergency');
await c.phoneNumbers.update({ phoneNumber: '+914400000000' }, { menuMode: 'menu_first' });
xml = await c.controller.incomingCall(c.request('/api/telephony/voice/incoming'), { CallSid: 'CA17', To: '+914400000000', From: '+919876543210' });
assert.match(xml, /<Gather/, 'menu_first line answers with the keypad menu');
assert.match(xml, /Welcome to the hospital/);
await c.phoneNumbers.update({ phoneNumber: '+914400000000' }, { menuMode: null });
delete process.env.AZURE_OPENAI_API_KEY;
xml = await c.controller.incomingCall(c.request('/api/telephony/voice/incoming'), { CallSid: 'CA18', To: '+914400000000', From: '+919876543210' });
assert.match(xml, /<Gather/, 'no AI configured → keypad menu, not a dead call');
process.env.AZURE_OPENAI_API_KEY = 'k';
const broken = new TelephonyController({ ...c.service, resolveInboundNumber: async () => { throw new Error('db down'); }, markFallback: async () => undefined, backupChain: async () => ['+914422222222'], rememberBaseUrl() {} }, { signatureValidationEnabled: false, publicBaseUrl: () => 'https://ivr.test', callerId: '' }, {});
xml = await broken.incomingCall(c.request('/api/telephony/voice/incoming'), { CallSid: 'CA19', To: '+914400000000' });
assert.match(xml, /<Number>\+914422222222<\/Number>/, 'database failure while answering → human backup');
console.log('OK controller: AI fallback, emergency chain, keypad menu (keys, speech, retries, menu_first, no AI)');

/* 6. Bridge against a fake Azure realtime server */
const azureServer = new WebSocketServer({ port: 0 });
await new Promise((r) => azureServer.on('listening', r));
const azurePort = azureServer.address().port;
let azureBehaviour = 'normal';
const azureSockets = [];
azureServer.on('connection', (ws) => {
  azureSockets.push(ws);
  ws.received = [];
  ws.on('message', (raw) => ws.received.push(JSON.parse(raw.toString())));
});
const azureModule = load('modules/realtime/azure-realtime.js');
const realBuild = azureModule.buildAzureRealtimeConnection;

class FakeTwilioSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.sent = [];
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
}

function bridgeSetup(supportedLanguages = ['English']) {
  const log = { fallback: [], emergency: [], escalations: [], transfers: [] };
  const telephony = {
    markFallback: async (sid, reason) => log.fallback.push([sid, reason]),
    markEmergency: async (sid, reason) => (log.emergency.push([sid, reason]), true),
    attachConversation: async () => undefined,
    updateCallStatus: async () => undefined,
    resolveTransferTarget: async () => '+914422222222',
    transferCallForEscalation: async (e) => (log.transfers.push(e), true),
    mappingFor: async () => null,
    recordMenuSelection: async () => undefined,
  };
  const escalations = {
    create: async (input) => (log.escalations.push(input), { escalationId: `e${log.escalations.length}`, status: 'queued' }),
    recordTransfer: async () => undefined,
    abandonIfUnanswered: async () => null,
  };
  const realtime = {
    startSession: async () => ({
      session: { conversationId: 'conv-1' },
      fallbackMessage: 'Sorry, I cannot help with that.',
      escalationMessage: 'Connecting you.',
      organizationName: 'Test Hospital',
      instructions: 'You are a test.',
      greetingInstruction: 'Greet.',
      voice: 'alloy',
      supportedLanguages,
      domainCode: 'hospital',
      industryType: 'healthcare',
    }),
    recordCallerText: async () => undefined,
    recordAssistantText: async () => undefined,
    unregisterClient: async () => undefined,
  };
  const tools = { appliesTo: () => false, endSession: () => undefined, startSession: () => undefined, definitions: () => [], directoryContext: async () => ({ instructions: '', vocabulary: '' }), instructions: () => '' };
  const bridge = new TelephonyBridgeService(realtime, telephony, escalations, new EscalationDetectorService(), tools);
  return { bridge, log };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(predicate, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return true;
    await wait(20);
  }
  return false;
}
function startCall(bridge, callSid, extra = {}) {
  const twilioWs = new FakeTwilioSocket();
  void bridge.handleConnection(twilioWs, `client-${callSid}`, new URLSearchParams());
  twilioWs.emit('message', Buffer.from(JSON.stringify({
    event: 'start',
    start: { streamSid: 'MZ1', callSid, customParameters: { domainCode: 'hospital', from: '+919876543210', to: '+914400000000', streamToken: issueStreamToken(callSid), ...extra } },
  })));
  return twilioWs;
}

azureModule.buildAzureRealtimeConnection = () => ({ url: `ws://127.0.0.1:${azurePort}`, headers: {} });

// 6a. emergency words from the caller → emergency routing, stream closed, no agent wait
{
  const { bridge, log } = bridgeSetup();
  const twilioWs = startCall(bridge, 'CB1');
  assert.ok(await until(() => azureSockets.length === 1 && azureSockets[0].received.length >= 2), 'session opened');
  assert.equal(azureSockets[0].received[0].type, 'session.update');
  const tool = azureSockets[0].received[0].session.tools.find((t) => t.name === 'escalate_to_human');
  assert.ok(tool.parameters.properties.emergency, 'escalate_to_human offers the emergency flag');
  azureSockets[0].send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'my father has chest pain and is not breathing', item_id: 'i1' }));
  assert.ok(await until(() => twilioWs.readyState === 3), 'stream closed so Twilio dials the emergency chain');
  assert.deepEqual(log.emergency[0][0], 'CB1');
  assert.equal(log.escalations[0].skillGroup, 'emergency');
  assert.equal(log.escalations[0].priority, 'urgent');
  assert.equal(log.transfers.length, 0, 'emergency does not wait for an agent transfer');
  console.log('OK bridge: emergency words → immediate emergency hand-off');
}

// 6b. the model asks for an emergency transfer through the tool
{
  const { bridge, log } = bridgeSetup();
  const twilioWs = startCall(bridge, 'CB2');
  assert.ok(await until(() => azureSockets.length === 2 && azureSockets[1].received.length >= 2));
  azureSockets[1].send(JSON.stringify({ type: 'response.created' }));
  azureSockets[1].send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'escalate_to_human', call_id: 'c1', arguments: JSON.stringify({ reason: 'unconscious patient', emergency: true }) }));
  assert.ok(await until(() => twilioWs.readyState === 3));
  assert.equal(log.emergency.length, 1);
  console.log('OK bridge: escalate_to_human with emergency=true → emergency hand-off');
}

// 6c. Azure drops mid-call → fallback to a person, not silence
{
  const { bridge, log } = bridgeSetup();
  const twilioWs = startCall(bridge, 'CB3');
  assert.ok(await until(() => azureSockets.length === 3 && azureSockets[2].received.length >= 2));
  azureSockets[2].close();
  assert.ok(await until(() => twilioWs.readyState === 3));
  assert.deepEqual(log.fallback[0], ['CB3', 'ai_disconnected']);
  console.log('OK bridge: Azure disconnect mid-call → fallback hand-off');
}

// 6d. DTMF during the AI call: 9 → person, 0 → emergency, 1 → intent passed to the model
{
  const { bridge, log } = bridgeSetup();
  const twilioWs = startCall(bridge, 'CB4');
  assert.ok(await until(() => azureSockets.length === 4 && azureSockets[3].received.length >= 2));
  twilioWs.emit('message', Buffer.from(JSON.stringify({ event: 'dtmf', dtmf: { digit: '1', track: 'inbound_track' } })));
  assert.ok(await until(() => azureSockets[3].received.some((e) => e.type === 'conversation.item.create')));
  const note = azureSockets[3].received.find((e) => e.type === 'conversation.item.create');
  assert.match(note.item.content[0].text, /appointment booking/);
  twilioWs.emit('message', Buffer.from(JSON.stringify({ event: 'dtmf', dtmf: { digit: '9' } })));
  assert.ok(await until(() => log.escalations.length === 1));
  assert.equal(log.escalations[0].priority, 'high');
  assert.ok(await until(() => log.transfers.length === 1), 'queued → transferred to the backup person');
  twilioWs.emit('message', Buffer.from(JSON.stringify({ event: 'dtmf', dtmf: { digit: '0' } })));
  assert.ok(await until(() => twilioWs.readyState === 3), 'emergency key overrides an escalation already in progress');
  assert.equal(log.emergency.length, 1);
  console.log('OK bridge: keypad during the AI call (intent, person, emergency)');
}

// 6e. invented tool names count as failures; three in a row → person
{
  const { bridge, log } = bridgeSetup();
  startCall(bridge, 'CB5');
  assert.ok(await until(() => azureSockets.length === 5 && azureSockets[4].received.length >= 2));
  for (let i = 0; i < 3; i += 1) {
    azureSockets[4].send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'delete_everything', call_id: `x${i}`, arguments: '{}' }));
  }
  assert.ok(await until(() => log.escalations.length === 1));
  assert.match(log.escalations[0].escalationReason, /system errors/);
  console.log('OK bridge: repeated invalid tool calls → human');
}

// 6e2. reply language: English first; misheard English in Tamil script does not switch; real Tamil does
{
  const { bridge } = bridgeSetup(['English', 'Tamil']);
  const before = azureSockets.length;
  startCall(bridge, 'CB5L');
  assert.ok(await until(() => azureSockets.length === before + 1 && azureSockets[before].received.length >= 2));
  const ws = azureSockets[before];
  assert.match(ws.received[0].session.instructions, /Current reply language for this caller: English/);
  ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'யஸ் ப்ளீஸ் புக் இட்', item_id: 'l1' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(ws.received.filter((e) => e.type === 'session.update').length, 1, 'misheard English: no language change');
  ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'எனக்கு நாளைக்கு டாக்டர் பாக்கணும்', item_id: 'l2' }));
  assert.ok(await until(() => ws.received.filter((e) => e.type === 'session.update').length === 2));
  const update = ws.received.filter((e) => e.type === 'session.update')[1];
  assert.match(update.session.instructions, /Current reply language for this caller: Tamil/);
  assert.equal(update.session.type, 'realtime');
  console.log('OK bridge: English first, Tamil only on real Tamil (session instructions updated)');
}

// 6f. Azure never answers the handshake → timeout → fallback
{
  process.env.REALTIME_CONNECT_TIMEOUT_MS = '1000';
  const silent = net.createServer(() => undefined);
  await new Promise((r) => silent.listen(0, r));
  azureModule.buildAzureRealtimeConnection = () => ({ url: `ws://127.0.0.1:${silent.address().port}`, headers: {} });
  const { bridge, log } = bridgeSetup();
  const twilioWs = startCall(bridge, 'CB6');
  assert.ok(await until(() => twilioWs.readyState === 3, 4000), 'caller handed off after the connect timeout');
  assert.deepEqual(log.fallback[0], ['CB6', 'ai_connect_timeout']);
  silent.close();
  console.log('OK bridge: Azure connect timeout → fallback');
}

// 6g. Azure refuses connections → one retry → fallback
{
  const closedPort = await new Promise((r) => {
    const probe = net.createServer();
    probe.listen(0, () => {
      const port = probe.address().port;
      probe.close(() => r(port));
    });
  });
  azureModule.buildAzureRealtimeConnection = () => ({ url: `ws://127.0.0.1:${closedPort}`, headers: {} });
  const { bridge, log } = bridgeSetup();
  const twilioWs = startCall(bridge, 'CB7');
  assert.ok(await until(() => twilioWs.readyState === 3, 4000));
  assert.deepEqual(log.fallback[0], ['CB7', 'ai_unavailable']);
  console.log('OK bridge: Azure unreachable → retry once → fallback');
}

// 6h. no Azure configuration → no retry, fallback
{
  azureModule.buildAzureRealtimeConnection = realBuild;
  delete process.env.AZURE_OPENAI_API_KEY;
  const { bridge, log } = bridgeSetup();
  const twilioWs = startCall(bridge, 'CB8');
  assert.ok(await until(() => twilioWs.readyState === 3));
  assert.deepEqual(log.fallback[0], ['CB8', 'ai_not_configured']);
  console.log('OK bridge: Azure not configured → fallback');
}

// 6i. forged stream (no token) → closed without any AI session
{
  const { bridge, log } = bridgeSetup();
  const twilioWs = new FakeTwilioSocket();
  void bridge.handleConnection(twilioWs, 'forged', new URLSearchParams());
  twilioWs.emit('message', Buffer.from(JSON.stringify({ event: 'start', start: { streamSid: 'MZ', callSid: 'CBX', customParameters: { streamToken: 'nope' } } })));
  assert.ok(await until(() => twilioWs.readyState === 3));
  assert.equal(log.fallback.length, 0);
  console.log('OK bridge: forged media stream rejected');
}

azureServer.close();
console.log('\nAll AI-failure, emergency and DTMF checks passed.');
process.exit(0);
