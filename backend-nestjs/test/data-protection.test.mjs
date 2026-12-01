/**
 * Phase 2 — audit trail, masking, retention, transcript masking.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { lastValueFrom, of, throwError } from 'rxjs';
import { expectStatus, fakeAudit, fakeRepo, load } from './helpers/fakes.mjs';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const { Reflector } = require('@nestjs/core');

const masking = await load('common/masking.js');
const { runWithContext } = await load('common/request-context.js');
const { AuditService } = await load('modules/audit/audit.service.js');
const { AuditInterceptor, AUDIT_KEY } = await load('modules/audit/audit.interceptor.js');
const { DataProtectionService } = await load('modules/data-protection/data-protection.service.js');
const { HospitalToolsService } = await load('modules/hospital/hospital-tools.service.js');
const { RealtimeService } = await load('modules/realtime/realtime.service.js');

/* 1. Masking */
assert.equal(masking.maskPhone('+919876543210'), '+91******3210');
assert.equal(masking.maskPhone('9876543210'), '******3210');
assert.equal(masking.maskPhone(''), '');
assert.equal(masking.maskIdentifier('PAT-20241105-0012'), 'PAT-*********0012');
assert.equal(masking.maskEmail('lakshmi.r@example.com'), 'l********@example.com');
assert.equal(masking.maskName('Lakshmi Ramesh'), 'L. R.');

const transcript = masking.maskSensitiveText('My number is 98765 43210, DOB 14/05/1990, mail me at priya@x.in, Aadhaar 1234 5678 9012');
assert.equal(transcript.masked, true);
assert.ok(!transcript.text.includes('98765'), 'phone masked');
assert.ok(!transcript.text.includes('1990'), 'date masked');
assert.ok(!transcript.text.includes('priya@'), 'email masked');
assert.ok(!transcript.text.includes('5678'), 'Aadhaar masked');
const routine = masking.maskSensitiveText('Your reference is AB12CD, appointment at 10:30 with Dr. Kumar in room 204');
assert.equal(routine.masked, false, 'booking references, times and short numbers stay readable');
assert.equal(routine.text, 'Your reference is AB12CD, appointment at 10:30 with Dr. Kumar in room 204');

const sanitized = masking.sanitizeMetadata({ password: 'x', accessToken: 'y', otp: '1234', phone: '+919876543210', email: 'a.b@c.in', note: 'call 9876543210', nested: { callerId: '9876543210' } });
assert.equal(sanitized.password, undefined);
assert.equal(sanitized.accessToken, undefined);
assert.equal(sanitized.otp, undefined);
assert.equal(sanitized.phone, '+91******3210');
assert.equal(sanitized.email, 'a**@c.in');
assert.equal(sanitized.nested.callerId, '******3210');
console.log('OK masking of phones, ids, emails, free text and metadata');

/* 2. AuditService writes context and sanitised metadata */
const auditRepo = fakeRepo('auditId');
const audit = new AuditService(auditRepo);
runWithContext({ correlationId: 'corr-12345678', ip: '10.0.0.9', userId: 'user-1', role: 'receptionist' }, () => {
  audit.record({ action: 'patient.lookup', resourceType: 'patient', resourceId: 'p-1', metadata: { phone: '+919876543210', token: 'secret' } });
});
await audit.flush();
const [row] = auditRepo.all();
assert.equal(row.actorType, 'user');
assert.equal(row.actorId, 'user-1');
assert.equal(row.actorRole, 'receptionist');
assert.equal(row.correlationId, 'corr-12345678');
assert.equal(row.sourceIp, '10.0.0.9');
assert.equal(row.outcome, 'success');
assert.ok(row.payloadJson.includes('******3210') && !row.payloadJson.includes('9876543210'), 'no raw phone in audit');
assert.ok(!row.payloadJson.includes('secret'), 'no secrets in audit');
audit.record({ action: 'auth.login', resourceType: 'user', outcome: 'failure', category: 'auth', actor: { type: 'anonymous', id: 'x@y.in' } });
await audit.flush();
assert.equal((await audit.search({ outcome: 'failure' })).total, 1);
assert.equal((await audit.search({ category: 'auth' })).items[0].actionName, 'auth.login');

// A failing repository never throws into the request.
const broken = new AuditService({ create: (x) => x, save: async () => { throw new Error('db down'); } });
broken.record({ action: 'x', resourceType: 'y' });
await broken.flush();
console.log('OK audit service: actor, role, correlation id, masking, never throws');

/* 3. Audit interceptor on a controller route */
const recorded = fakeAudit();
const interceptor = new AuditInterceptor(new Reflector(), recorded);
function routeContext(options, request) {
  const handler = function handler() {};
  Reflect.defineMetadata(AUDIT_KEY, options, handler);
  return { getType: () => 'http', getHandler: () => handler, switchToHttp: () => ({ getRequest: () => request }) };
}
await lastValueFrom(
  interceptor.intercept(
    routeContext({ action: 'billing.view', resourceType: 'billing', idFrom: { query: ['patientCode', 'phone'] }, recordQuery: ['phone'] }, { method: 'GET', query: { phone: '9876543210' }, params: {} }),
    { handle: () => of({ items: [1, 2] }) },
  ),
);
assert.equal(recorded.events[0].action, 'billing.view');
assert.equal(recorded.events[0].resourceId, 'phone:******3210', 'phone masked in resource id');
assert.equal(recorded.events[0].metadata.resultCount, 2);
assert.equal(recorded.events[0].category, 'data_access');
await assert.rejects(
  lastValueFrom(
    interceptor.intercept(routeContext({ action: 'appointment.cancel', resourceType: 'appointment', idFrom: { param: 'appointmentId' } }, { method: 'PUT', query: {}, params: { appointmentId: 'a-1' } }), {
      handle: () => throwError(() => Object.assign(new Error('nope'), { status: 404 })),
    }),
  ),
);
assert.equal(recorded.events[1].outcome, 'failure');
assert.equal(recorded.events[1].resourceId, 'a-1');
assert.equal(recorded.events[1].category, 'data_change');
console.log('OK audit interceptor: success, failure, masked identifiers');

/* 4. IVR tool calls are audited with the caller as actor */
const toolAudit = fakeAudit();
const lakshmi = { patientId: 'pat-1', patientCode: 'PAT-1', fullName: 'Lakshmi Ramesh', phoneNumber: '+919876543210', dateOfBirth: null };
const patients = { createQueryBuilder: () => ({ where() { return this; }, orderBy() { return this; }, getOne: async () => lakshmi, getMany: async () => [lakshmi] }) };
const hospital = { listUpcomingAppointmentsForPatient: async () => [], listDoctors: async () => [] };
const tools = new HospitalToolsService(hospital, { isConfigured: false }, patients, toolAudit);
tools.startSession('call-1', { callerPhone: '+919876543210', conversationId: 'conv-1', organizationName: 'Test Hospital' });
await tools.execute('call-1', 'verify_patient', { full_name: 'Lakshmi' });
await tools.execute('call-1', 'find_doctors', {});
assert.equal(toolAudit.events.length, 1, 'directory lookups are not audited');
assert.equal(toolAudit.events[0].action, 'ivr_tool.verify_patient');
assert.equal(toolAudit.events[0].actor.type, 'caller');
assert.equal(toolAudit.events[0].actor.id, '+91******3210');
assert.equal(toolAudit.events[0].resourceId, 'pat-1');
tools.startSession('call-2', { conversationId: 'conv-2', organizationName: 'Test Hospital' });
await tools.execute('call-2', 'get_bills', {});
assert.equal(toolAudit.events[1].outcome, 'denied', 'unverified access is recorded as denied');
console.log('OK IVR tool calls audited (caller actor, masked number, denied when unverified)');

/* 5. Transcripts are masked before storage */
const stored = [];
const realtime = new RealtimeService({}, {}, {}, {}, { addMessage: async (message) => stored.push(message) });
realtime.sessions.set('c1', { clientId: 'c1', conversationId: 'conv-1', nextSequenceNo: 1 });
await realtime.recordCallerText('c1', 'my number is 9876543210');
await realtime.recordAssistantText('c1', 'Thank you, I found your booking AB12CD.');
assert.equal(stored[0].messageText, 'my number is ********10');
assert.equal(stored[0].isMasked, true);
assert.equal(stored[1].messageText, 'Thank you, I found your booking AB12CD.');
assert.equal(stored[1].isMasked, false);
process.env.TRANSCRIPT_MASKING = 'false';
await realtime.recordCallerText('c1', 'my number is 9876543210');
assert.equal(stored[2].messageText, 'my number is 9876543210', 'masking can be switched off explicitly');
delete process.env.TRANSCRIPT_MASKING;
console.log('OK transcript masking before storage');

/* 6. Retention policies and purge run */
const policies = fakeRepo('dataType');
await policies.save({ dataType: 'transcripts', retentionDays: 365, description: 'x', updatedAt: new Date(), updatedBy: null });
await policies.save({ dataType: 'audit_logs', retentionDays: 2555, description: 'x', updatedAt: new Date(), updatedBy: null });
await policies.save({ dataType: 'call_recordings', retentionDays: null, description: 'x', updatedAt: new Date(), updatedBy: null });
const dpAudit = fakeAudit();
const dp = new DataProtectionService(policies, fakeRepo('patientId'), {}, dpAudit);
const cutoffs = {};
dp.registerPurger('transcripts', async (cutoff) => ((cutoffs.transcripts = cutoff), 7));
dp.registerPurger('call_recordings', async () => {
  throw new Error('should not run: keep forever');
});
const now = new Date('2026-11-30T00:00:00Z');
const results = await dp.runRetention(now);
assert.equal(results.transcripts, 7);
assert.equal(results.call_recordings, undefined, 'null retention = keep');
assert.equal(cutoffs.transcripts.toISOString(), '2025-11-30T00:00:00.000Z');
await expectStatus(dp.updatePolicy('audit_logs', 30, 'admin@h.in'), 400, 'audit logs kept at least a year');
await expectStatus(dp.updatePolicy('transcripts', 0, 'admin@h.in'), 400, 'zero days refused');
await expectStatus(dp.updatePolicy('nope', 10, 'admin@h.in'), 404, 'unknown data type');
await dp.updatePolicy('transcripts', 180, 'admin@h.in');
assert.equal((await policies.findOne({ where: { dataType: 'transcripts' } })).retentionDays, 180);
assert.ok(dpAudit.events.some((e) => e.action === 'data_protection.retention_changed'));
const erasure = new DataProtectionService(policies, fakeRepo('patientId'), {}, dpAudit);
await erasure.patients.save({ patientId: 'p-9', patientCode: 'PAT-9', phoneNumber: '9876543210' });
await expectStatus(erasure.erasePatient('p-9', 'PAT-8'), 400, 'erasure needs the exact patient code');
console.log('OK retention policies, purge run, erasure confirmation');

console.log('\nAll audit and data protection checks passed.');
