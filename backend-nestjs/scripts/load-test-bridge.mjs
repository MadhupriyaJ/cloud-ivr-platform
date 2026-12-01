#!/usr/bin/env node
/**
 * Bridge load test: N concurrent simulated phone calls through the real
 * TelephonyBridgeService, each streaming 20 ms G.711 frames in real time to a
 * local fake Azure Realtime server that echoes audio back.
 *
 * Measures what this backend adds: relay latency per audio frame, event-loop
 * delay, CPU and memory. It does NOT measure Azure OpenAI or Twilio capacity
 * (quota, model latency, carrier limits) — those must be checked with the
 * providers and a real-call test.
 *
 *   npm run build
 *   node scripts/load-test-bridge.mjs --calls 50 --seconds 20
 */
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const DIST = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'dist');
const { WebSocketServer } = require('ws');

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > -1 ? Number(process.argv[index + 1]) : fallback;
};
const CALLS = arg('calls', 50);
const SECONDS = arg('seconds', 20);
const FRAME_MS = 20;

process.env.AUTH_JWT_SECRET ||= 'load-test-secret-0123456789abcdefghijklmnop';
process.env.REALTIME_CONNECT_TIMEOUT_MS = '15000';

const azure = require(join(DIST, 'modules/realtime/azure-realtime.js'));
const { TelephonyBridgeService } = require(join(DIST, 'modules/telephony/telephony-bridge.service.js'));
const { EscalationDetectorService } = require(join(DIST, 'modules/escalations/escalation-detector.service.js'));
const { issueStreamToken } = require(join(DIST, 'modules/telephony/stream-token.js'));
const { Logger } = require('@nestjs/common');
Logger.overrideLogger(['error']);

/* fake Azure: echo every appended audio frame back as assistant audio */
const server = new WebSocketServer({ port: 0, perMessageDeflate: false });
await new Promise((r) => server.on('listening', r));
const sentAt = new Map(); // callIndex -> queue of send times
server.on('connection', (ws, request) => {
  const call = Number(new URL(request.url, 'http://x').searchParams.get('call'));
  ws.on('message', (raw) => {
    const event = JSON.parse(raw.toString());
    if (event.type !== 'input_audio_buffer.append') return;
    sentAt.get(call).push(performance.now());
    ws.send(JSON.stringify({ type: 'response.output_audio.delta', item_id: `item-${call}`, delta: event.audio }));
  });
});
let callCounter = 0;
azure.buildAzureRealtimeConnection = () => ({ url: `ws://127.0.0.1:${server.address().port}/?call=${callCounter++}`, headers: {} });

const noop = async () => undefined;
const bridge = new TelephonyBridgeService(
  {
    startSession: async () => ({ session: { conversationId: '00000000-0000-4000-8000-000000000000' }, fallbackMessage: '', escalationMessage: '', organizationName: 'Load Test', instructions: 'x', greetingInstruction: 'hi', voice: 'alloy', supportedLanguages: ['English'], domainCode: 'hospital', industryType: 'healthcare' }),
    recordCallerText: noop,
    recordAssistantText: noop,
    unregisterClient: noop,
  },
  { markFallback: noop, markEmergency: async () => true, attachConversation: noop, updateCallStatus: noop, mappingFor: async () => null, recordMenuSelection: noop },
  { abandonIfUnanswered: async () => null },
  new EscalationDetectorService(),
  { appliesTo: () => false, endSession: () => undefined, startSession: () => undefined, definitions: () => [], directoryContext: async () => ({ instructions: '', vocabulary: '' }), instructions: () => '' },
);

class FakeTwilio extends EventEmitter {
  constructor(index, latencies) {
    super();
    this.readyState = 1;
    this.index = index;
    this.latencies = latencies;
    this.received = 0;
  }
  send(data) {
    const message = JSON.parse(data);
    if (message.event !== 'media') return;
    const sent = sentAt.get(this.index).shift();
    if (sent !== undefined) this.latencies.push(performance.now() - sent);
    this.received += 1;
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
}

const frame = Buffer.alloc(160, 0xff).toString('base64'); // 20 ms of μ-law silence
const latencies = [];
const loop = monitorEventLoopDelay({ resolution: 10 });
const cpuStart = process.cpuUsage();
const memStart = process.memoryUsage().rss;

console.log(`Starting ${CALLS} concurrent calls for ${SECONDS}s …`);
const sockets = [];
for (let i = 0; i < CALLS; i += 1) {
  sentAt.set(i, []);
  const twilio = new FakeTwilio(i, latencies);
  sockets.push(twilio);
  void bridge.handleConnection(twilio, `load-${i}`, new URLSearchParams());
  twilio.emit('message', Buffer.from(JSON.stringify({ event: 'start', start: { streamSid: `MZ${i}`, callSid: `CALOAD${i}`, customParameters: { streamToken: issueStreamToken(`CALOAD${i}`), from: '+910000000000' } } })));
}
await new Promise((r) => setTimeout(r, 1500)); // sessions open
loop.enable();
const started = performance.now();
let sent = 0;
let timestamp = 0;
const timer = setInterval(() => {
  timestamp += FRAME_MS;
  for (const twilio of sockets) {
    twilio.emit('message', Buffer.from(JSON.stringify({ event: 'media', media: { timestamp: String(timestamp), payload: frame } })));
    sent += 1;
  }
}, FRAME_MS);
await new Promise((r) => setTimeout(r, SECONDS * 1000));
clearInterval(timer);
await new Promise((r) => setTimeout(r, 500));
loop.disable();
const elapsed = (performance.now() - started) / 1000;
const cpu = process.cpuUsage(cpuStart);
for (const twilio of sockets) twilio.emit('message', Buffer.from(JSON.stringify({ event: 'stop' })));

latencies.sort((a, b) => a - b);
const pct = (p) => (latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))].toFixed(1) : 'n/a');
const received = sockets.reduce((sum, s) => sum + s.received, 0);
const result = {
  calls: CALLS,
  seconds: Math.round(elapsed),
  framesSent: sent,
  framesRelayedBack: received,
  delivery: `${((received / sent) * 100).toFixed(1)}%`,
  relayLatencyMs: { p50: pct(50), p95: pct(95), p99: pct(99), max: latencies.length ? latencies.at(-1).toFixed(1) : 'n/a' },
  eventLoopDelayMs: { p50: (loop.percentile(50) / 1e6).toFixed(1), p99: (loop.percentile(99) / 1e6).toFixed(1), max: (loop.max / 1e6).toFixed(1) },
  cpuPercentOfOneCore: (((cpu.user + cpu.system) / 1000 / (elapsed * 1000)) * 100).toFixed(1),
  rssGrowthMb: ((process.memoryUsage().rss - memStart) / 1024 / 1024).toFixed(1),
};
console.log(JSON.stringify(result, null, 2));
server.close();
process.exit(0);
