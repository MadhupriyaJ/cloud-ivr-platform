/**
 * Phase 8 — multi-instance coordination and Redis fallbacks.
 * No Redis server is needed: the coordinator is exercised with an in-memory
 * stand-in, and RedisService is pointed at an unreachable Redis to prove the
 * fallbacks never block.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { fakeRepo } from './helpers/fakes.mjs';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const DIST = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const load = (path) => require(`${DIST}/${path}`);

process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-1234567890';

const { RedisService } = load('common/redis.service.js');
const { RateLimiterService } = load('common/rate-limiter.js');
const { EscalationEventsService } = load('modules/escalations/escalation-events.service.js');
const { EscalationsService } = load('modules/escalations/escalations.service.js');
const { AgentsService } = load('modules/agents/agents.service.js');
const { ClusterCoordinator } = load('modules/cluster/cluster.module.js');

/* 1. An in-memory "Redis" shared by two instances */
function sharedBus() {
  const locks = new Set();
  const once = new Set();
  const channels = new Map();
  const counters = new Map();
  return (instanceId) => ({
    configured: true,
    instanceId,
    async withLock(name, _ttl, task) {
      if (locks.has(name)) return false;
      locks.add(name);
      try {
        await task();
      } finally {
        locks.delete(name);
      }
      return true;
    },
    async setOnce(key) {
      if (once.has(key)) return false;
      once.add(key);
      return true;
    },
    async publish(channel, message) {
      for (const handler of channels.get(channel) ?? []) handler(message);
      return true;
    },
    subscribe(channel, handler) {
      if (!channels.has(channel)) channels.set(channel, []);
      channels.get(channel).push(handler);
    },
    rateLimitStore: () => ({
      increment: async (key, windowMs) => {
        const value = (counters.get(key) ?? 0) + 1;
        counters.set(key, value);
        return { count: value, resetAt: Date.now() + windowMs };
      },
      reset: async (key) => counters.delete(key),
    }),
  });
}

function instance(bus, id) {
  const redis = bus(id);
  const events = new EscalationEventsService();
  const rateLimiter = new RateLimiterService();
  const nonces = [];
  const auth = { useNonceStore: (fn) => nonces.push(fn) };
  const escalations = { useLock: (fn) => (escalations.lock = fn) };
  const dataProtection = { useRunGuard: (fn) => (dataProtection.guard = fn) };
  const reminders = { useRunGuard: (fn) => (reminders.guard = fn) };
  new ClusterCoordinator(redis, rateLimiter, auth, events, escalations, dataProtection, reminders).onModuleInit();
  return { redis, events, rateLimiter, nonces, escalations, dataProtection, reminders };
}

const bus = sharedBus();
const a = instance(bus, 'instance-a');
const b = instance(bus, 'instance-b');

// Agent desk fan-out: a websocket on B sees an event raised on A; backend listeners on B do not run.
const deskB = [];
b.events.subscribe('desk-b', (event) => deskB.push(event.type));
const backendB = [];
b.events.on('escalation.assigned', (event) => backendB.push(event));
const deskA = [];
a.events.subscribe('desk-a', (event) => deskA.push(event.type));
a.events.publish({ type: 'escalation.assigned', escalation: { escalationId: 'e1', callSid: 'CA1' } });
await new Promise((r) => setTimeout(r, 10));
assert.deepEqual(deskA, ['escalation.assigned'], 'local desk still gets it once');
assert.deepEqual(deskB, ['escalation.assigned'], 'remote desk gets it');
assert.equal(backendB.length, 0, 'remote backend listeners (phone transfer) are not triggered twice');
console.log('OK agent desk events fan out across instances without double side effects');

// Shared rate limits
for (let i = 0; i < 3; i += 1) await a.rateLimiter.hit('login:ip:1.1.1.1', 4, 60_000);
assert.equal((await b.rateLimiter.hit('login:ip:1.1.1.1', 4, 60_000)).allowed, true);
assert.equal((await b.rateLimiter.hit('login:ip:1.1.1.1', 4, 60_000)).allowed, false, 'limit counted across instances');

// Single-use tickets
assert.equal(await a.nonces[0]('ws-ticket:n1', 60_000), true);
assert.equal(await b.nonces[0]('ws-ticket:n1', 60_000), false, 'a ticket used on A is refused on B');
console.log('OK shared rate limits and single-use tickets');

// Locks: retention and reminders run on one instance at a time
let runs = 0;
let release;
const slow = new Promise((r) => (release = r));
const first = a.dataProtection.guard(async () => {
  runs += 1;
  await slow;
});
await b.dataProtection.guard(async () => {
  runs += 1;
});
assert.equal(runs, 1, 'second instance skips while the first holds the lock');
release();
await first;
console.log('OK distributed locks for scheduled jobs');

/* 2. Queue dispatch cannot double-assign with two instances */
function fakeRepoWith(idField) {
  return fakeRepo(idField);
}
const agentRepo = fakeRepoWith('agentId');
const escalationRepo = fakeRepoWith('escalationId');
await agentRepo.save({ agentId: 'ag1', name: 'Priya', email: 'p@h.in', skillGroup: null, availabilityStatus: 'available', activeEscalations: 0, maxConcurrent: 1, isActive: true });
const conversations = { findById: async () => null, markEscalated: async () => undefined, assignAgent: async () => undefined, closeConversation: async () => undefined, listMessages: async () => [] };
const agents = new AgentsService(agentRepo);
const lockBus = sharedBus();
const serviceA = new EscalationsService(escalationRepo, agents, conversations, new EscalationEventsService());
const serviceB = new EscalationsService(escalationRepo, agents, conversations, new EscalationEventsService());
const lockA = lockBus('a');
const lockB = lockBus('b');
serviceA.useLock((name, task) => lockA.withLock(name, 1000, task));
serviceB.useLock((name, task) => lockB.withLock(name, 1000, task));
await escalationRepo.save({ escalationId: 'q1', conversationId: 'c1', status: 'queued', priority: 'normal', escalatedAt: new Date(), skillGroup: null, queueName: 'default' });
const [dispatchedA, dispatchedB] = await Promise.all([serviceA.dispatchQueued(), serviceB.dispatchQueued()]);
assert.equal(dispatchedA + dispatchedB, 1, 'exactly one instance assigns the queued escalation');
assert.equal((await agentRepo.findOne({ where: { agentId: 'ag1' } })).activeEscalations, 1, 'agent capacity claimed once');
console.log('OK queue dispatch serialised across instances');

/* 3. RedisService with an unreachable Redis: everything degrades, nothing blocks */
const closedPort = await new Promise((r) => {
  const probe = net.createServer();
  probe.listen(0, () => {
    const port = probe.address().port;
    probe.close(() => r(port));
  });
});
process.env.REDIS_URL = `redis://127.0.0.1:${closedPort}`;
const redis = new RedisService();
redis.onModuleInit();
const started = Date.now();
let ran = false;
assert.equal(await redis.withLock('x', 1000, async () => void (ran = true)), true);
assert.equal(ran, true, 'lock falls back to running locally');
assert.equal(await redis.setOnce('k', 1000), true);
assert.equal(await redis.setOnce('k', 1000), false, 'single-use falls back to in-process');
assert.equal(await redis.publish('agent-desk', 'x'), false);
assert.equal((await redis.ping()).ok, false);
const limiter = new RateLimiterService();
limiter.useStore(redis.rateLimitStore());
assert.equal((await limiter.hit('k', 1, 60_000)).allowed, true);
assert.equal((await limiter.hit('k', 1, 60_000)).allowed, false, 'limiter falls back to in-process counting');
assert.ok(Date.now() - started < 3000, 'no call waited on the dead Redis');
await redis.onModuleDestroy();
delete process.env.REDIS_URL;
const single = new RedisService();
single.onModuleInit();
assert.equal(single.configured, false);
assert.equal((await single.ping()).ok, true, 'not configured = single instance, healthy');
console.log('OK Redis unavailable or absent: graceful fallbacks, no blocking');

console.log('\nAll cluster coordination checks passed.');
process.exit(0);
