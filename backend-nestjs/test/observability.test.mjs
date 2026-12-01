/**
 * Phase 9 — telemetry, structured logs, readiness, error reporting.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const DIST = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const load = (path) => require(`${DIST}/${path}`);
const { WebSocketServer } = require('ws');
const { HttpException, NotFoundException } = require('@nestjs/common');

process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-1234567890';
delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;

const { TelemetryService, JsonLogger, useJsonLogs, __maskLogText, startTelemetry } = load('common/telemetry.js');
const { runWithContext } = load('common/request-context.js');
const { HealthController, TelemetryExceptionFilter } = load('common/health.controller.js');
const { TelephonyBridgeService } = load('modules/telephony/telephony-bridge.service.js');
const { EscalationDetectorService } = load('modules/escalations/escalation-detector.service.js');
const { issueStreamToken } = load('modules/telephony/stream-token.js');

/* 1. Telemetry service without Application Insights */
assert.equal(startTelemetry(), false, 'no connection string → App Insights off, nothing breaks');
const telemetry = new TelemetryService();
telemetry.metric('ai.connect_ms', 120);
telemetry.metric('ai.connect_ms', 80);
telemetry.event('calls.incoming', { domain: 'hospital' });
assert.equal(telemetry.gauge('calls.active', +1), 1);
assert.equal(telemetry.gauge('calls.active', -1), 0);
assert.equal(telemetry.gauge('calls.active', -1), 0, 'gauge never negative');
assert.equal(await telemetry.measure('hms.call', async () => 'ok'), 'ok');
await assert.rejects(telemetry.measure('hms.call', async () => { throw new Error('down'); }));
const snap = telemetry.snapshot();
assert.deepEqual(snap.metrics['ai.connect_ms'], { count: 2, avg: 100, min: 80, max: 120 });
assert.equal(snap.metrics['calls.incoming'].count, 1);
assert.equal(snap.metrics['hms.call.duration_ms'].count, 2);
assert.equal(snap.metrics['hms.call.failure'].count, 1);
assert.equal(snap.appInsights, false);
console.log('OK telemetry counters, gauges, timings (no Application Insights needed)');

/* 2. Structured logs */
assert.equal(useJsonLogs(), false);
process.env.NODE_ENV = 'production';
assert.equal(useJsonLogs(), true, 'JSON logs by default in production');
process.env.LOG_FORMAT = 'pretty';
assert.equal(useJsonLogs(), false);
delete process.env.LOG_FORMAT;
process.env.NODE_ENV = 'test';
const written = [];
const originalOut = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk) => (written.push(String(chunk)), true);
runWithContext({ correlationId: 'corr-abcdef12', callSid: 'CA123' }, () => new JsonLogger().log('Inbound call from +919876543210 to 9840012345', 'TelephonyController'));
process.stdout.write = originalOut;
const line = JSON.parse(written[0]);
assert.equal(line.level, 'info');
assert.equal(line.context, 'TelephonyController');
assert.equal(line.correlationId, 'corr-abcdef12');
assert.equal(line.callSid, 'CA123');
assert.ok(!line.msg.includes('9876543210') && !line.msg.includes('9840012345'), 'phone numbers masked in logs');
assert.equal(__maskLogText('call CA0123456789abcdef id 5d3c2b1a-1234-4abc-9def-123456789012'), 'call CA0123456789abcdef id 5d3c2b1a-1234-4abc-9def-123456789012', 'ids untouched');
console.log('OK structured JSON logs with correlation id, call id and masking');

/* 3. Readiness */
function health({ db = true, redisConfigured = false, redisOk = true, hmsOk = true } = {}) {
  return new HealthController(
    { query: async () => (db ? [{ ok: 1 }] : Promise.reject(new Error('db down'))) },
    { configured: redisConfigured, ping: async () => ({ ok: redisOk, latencyMs: 1 }) },
    telemetry,
    { health: async () => ({ provider: 'x', ok: hmsOk, latencyMs: 1, detail: hmsOk ? undefined : 'hms down' }) },
  );
}
const res = () => ({ code: 0, status(code) { this.code = code; return this; } });
let r = res();
let body = await health().ready(r);
assert.equal(r.code, 200);
assert.equal(body.status, 'ready');
r = res();
body = await health({ db: false }).ready(r);
assert.equal(r.code, 503, 'database down → not ready');
r = res();
await health({ redisConfigured: true, redisOk: false }).ready(r);
assert.equal(r.code, 503, 'configured Redis down → not ready');
r = res();
await health({ redisConfigured: false, redisOk: false }).ready(r);
assert.equal(r.code, 200, 'Redis not configured does not matter');
r = res();
body = await health({ hmsOk: false }).ready(r);
assert.equal(r.code, 200, 'HMS down is reported but calls can still be escalated');
assert.equal(body.checks.hms.ok, false);
console.log('OK readiness: critical vs non-critical dependencies');

/* 4. Unexpected errors are reported, client errors are not */
const reported = [];
const filter = new TelemetryExceptionFilter({ reply: () => undefined, isHeadersSent: () => false, end: () => undefined }, { exception: (error, props) => reported.push(props) });
const host = { getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ method: 'GET', path: '/api/x' }) }), getArgByIndex: () => ({}), getArgs: () => [{}, {}] };
try { filter.catch(new NotFoundException(), host); } catch { /* base filter may need a real adapter */ }
try { filter.catch(new Error('boom'), host); } catch { /* ignore */ }
try { filter.catch(new HttpException('bad gateway', 502), host); } catch { /* ignore */ }
assert.equal(reported.length, 2, '404 not reported; 500 and 502 reported');
assert.equal(reported[0].status, 500);
console.log('OK 5xx errors reported to telemetry');

/* 5. Call metrics from the bridge */
const azure = new WebSocketServer({ port: 0 });
await new Promise((r2) => azure.on('listening', r2));
const sockets = [];
azure.on('connection', (ws) => sockets.push(ws));
load('modules/realtime/azure-realtime.js').buildAzureRealtimeConnection = () => ({ url: `ws://127.0.0.1:${azure.address().port}`, headers: {} });
class FakeTwilio extends EventEmitter {
  constructor() { super(); this.readyState = 1; this.sent = []; }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { if (this.readyState !== 3) { this.readyState = 3; this.emit('close'); } }
}
const callTelemetry = new TelemetryService();
const bridge = new TelephonyBridgeService(
  { startSession: async () => ({ session: { conversationId: 'c1' }, fallbackMessage: '', escalationMessage: '', organizationName: 'H', instructions: 'x', greetingInstruction: 'hi', voice: 'alloy', supportedLanguages: ['English'], domainCode: 'hospital', industryType: 'healthcare' }), recordCallerText: async () => undefined, recordAssistantText: async () => undefined, unregisterClient: async () => undefined },
  { markFallback: async () => undefined, markEmergency: async () => true, attachConversation: async () => undefined, updateCallStatus: async () => undefined, mappingFor: async () => null },
  { abandonIfUnanswered: async () => null },
  new EscalationDetectorService(),
  { appliesTo: () => false, endSession: () => undefined, startSession: () => undefined, definitions: () => [], directoryContext: async () => ({ instructions: '', vocabulary: '' }), instructions: () => '' },
  callTelemetry,
);
const twilio = new FakeTwilio();
void bridge.handleConnection(twilio, 'client-obs', new URLSearchParams());
twilio.emit('message', Buffer.from(JSON.stringify({ event: 'start', start: { streamSid: 'MZ', callSid: 'CAOBS', customParameters: { streamToken: issueStreamToken('CAOBS'), from: '+919876543210' } } })));
const until = async (fn) => { for (let i = 0; i < 150 && !fn(); i += 1) await new Promise((r2) => setTimeout(r2, 20)); return fn(); };
assert.ok(await until(() => sockets.length === 1));
assert.equal(callTelemetry.gaugeValue('calls.active'), 1, 'active calls counted');
assert.ok(callTelemetry.snapshot().metrics['ai.connect_ms'], 'AI connect latency recorded');
sockets[0].send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
await new Promise((r2) => setTimeout(r2, 30));
sockets[0].send(JSON.stringify({ type: 'response.output_audio.delta', item_id: 'item1', delta: Buffer.alloc(160).toString('base64') }));
assert.ok(await until(() => callTelemetry.snapshot().metrics['ai.response_latency_ms']), 'caller-perceived response latency recorded');
twilio.emit('message', Buffer.from(JSON.stringify({ event: 'stop' })));
assert.ok(await until(() => callTelemetry.gaugeValue('calls.active') === 0), 'active calls released on hang-up');
azure.close();
console.log('OK call metrics: active calls, AI connect and response latency');

console.log('\nAll observability checks passed.');
process.exit(0);
