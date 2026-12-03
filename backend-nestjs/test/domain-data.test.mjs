/**
 * Two hospitals on one platform: each call, reminder and staff screen only
 * sees its own hospital's doctors, patients and bookings, and each domain may
 * connect to its own client system with its own (encrypted) credentials.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeAudit, fakeRepo } from './helpers/fakes.mjs';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const DIST = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const load = (path) => require(`${DIST}/${path}`);

process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-1234567890';
delete process.env.HMS_PROVIDER;
const { DatabaseHmsAdapter } = load('modules/hospital/hms/database-hms.adapter.js');
const { HttpHmsAdapter } = load('modules/hospital/hms/http-hms.adapter.js');
const { HmsAdapters } = load('modules/hospital/hms/hms-adapters.js');
const { HospitalToolsService } = load('modules/hospital/hospital-tools.service.js');
const { RemindersService } = load('modules/hospital/reminders.service.js');
const { HospitalController } = load('modules/hospital/hospital.controller.js');
const { IntegrationsService, connectionProblems } = load('modules/integrations/integrations.service.js');
const { encryptSecrets, decryptSecrets } = load('modules/integrations/integration-secrets.js');
const { runWithContext, setContextUser } = load('common/request-context.js');

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const as = (role, domainId, fn) =>
  runWithContext({ correlationId: 'test-correlation' }, () => {
    setContextUser('u1', role, domainId);
    return fn();
  });

/* 1. The built-in HMS adapter is bound to one hospital */
const calls = [];
const fakeService = {
  listDoctors: async (departmentId, domainId) => (calls.push(['listDoctors', domainId]), []),
  createPatient: async (input, domainId) => (calls.push(['createPatient', domainId]), { patientId: 'p', patientCode: 'PAT-1', fullName: input.fullName, phoneNumber: input.phoneNumber }),
  createAppointment: async (payload, domainId) => (calls.push(['createAppointment', domainId]), { appointmentId: 'a1', appointmentCode: 'APT-1' }),
};
const conditions = [];
const builder = () => {
  const q = {
    where: (sql, params) => (conditions.push([sql, params]), q),
    andWhere: (sql, params) => (conditions.push([sql, params]), q),
    orderBy: () => q,
    getOne: async () => null,
    getMany: async () => [],
  };
  return q;
};
const patientsRepo = { createQueryBuilder: builder, findOne: async ({ where }) => (calls.push(['findOne', where]), null), query: async (sql, params) => (calls.push(['query', sql, params]), []) };
const hospitalA = new DatabaseHmsAdapter(fakeService, patientsRepo, A);
await hospitalA.listDoctors();
await hospitalA.findPatientsByPhone('9123456780');
await hospitalA.findPatientByPhone('9123456780');
await hospitalA.getPatient('p9');
await hospitalA.createPatient({ fullName: 'Meena', phoneNumber: '+919123456780' });
await hospitalA.createAppointment({ idempotencyKey: 'k1', patientId: 'p', doctorId: 'd', departmentId: 'x', appointmentDate: '2026-12-10', appointmentTime: '09:00' });
await hospitalA.listAppointmentsForReminders('2026-12-01', '2026-12-03');
assert.deepEqual(calls.filter(([name]) => ['listDoctors', 'createPatient', 'createAppointment'].includes(name)).map(([, domain]) => domain), [A, A, A], 'doctors, patients and bookings are this hospital\'s');
assert.equal(conditions.filter(([sql, params]) => sql.includes('DomainId') && params.domainId === A).length, 2, 'patient look-ups by mobile stay inside the hospital');
assert.deepEqual(calls.find(([name]) => name === 'findOne')[1], { patientId: 'p9', domainId: A }, 'another hospital\'s patient id finds nothing');
const reminderQuery = calls.find(([name]) => name === 'query');
assert.match(reminderQuery[1], /d\.DomainId = @2/);
assert.equal(reminderQuery[2][2], A);
console.log('OK built-in HMS: doctors, patients, bookings and reminders of one hospital only');

/* 2. Every call reaches its own hospital */
const hmsFor = (doctors, booked) => ({
  findPatientsByPhone: async () => [{ patientId: `p-${doctors[0].doctorId}`, patientCode: 'PAT-1', fullName: 'Meena Ramesh', phoneNumber: '+919123456780', dateOfBirth: null }],
  findPatientByPhone: async () => null,
  listDoctors: async () => doctors,
  listUpcomingAppointmentsForPatient: async () => [],
  findConflictingAppointment: async () => null,
  createAppointment: async (input) => (booked.push(input), { ...input, appointmentId: `ap-${booked.length}`, appointmentCode: 'APT-20261210-ABC123' }),
  getDoctorSlots: async () => [],
});
const bookedA = [];
const bookedB = [];
const directory = {
  forDomain: async (domainId) =>
    domainId === A
      ? hmsFor([{ doctorId: 'dA', doctorName: 'Dr. Anand', departmentId: 'c', departmentName: 'Cardiology' }], bookedA)
      : hmsFor([{ doctorId: 'dB', doctorName: 'Dr. Bala', departmentId: 'o', departmentName: 'Orthopedics' }], bookedB),
};
const tools = new HospitalToolsService({}, { isConfigured: false, send: async () => ({ status: 'skipped', reason: 'not configured' }) }, {}, fakeAudit(), directory);
tools.startSession('callA', { organizationName: 'Hospital A', domainId: A });
tools.startSession('callB', { organizationName: 'Hospital B', domainId: B });
assert.match((await tools.directoryContext('callA')).instructions, /Dr\. Anand/);
assert.doesNotMatch((await tools.directoryContext('callA')).instructions, /Dr\. Bala/, 'hospital A callers never hear hospital B doctors');
assert.match((await tools.directoryContext('callB')).instructions, /Dr\. Bala/);
const doctorsB = await tools.execute('callB', 'find_doctors', { department: 'Cardiology' });
assert.ok(!JSON.stringify(doctorsB).includes('Anand'));
await tools.execute('callB', 'verify_patient', { phone_number: '9123456780' });
const refused = await tools.execute('callB', 'book_appointment', { doctor_id: 'dA', date: '2026-12-10', time: '09:00', patient_name: 'Meena' });
assert.notEqual(refused.booked, true, 'hospital A\'s doctor cannot be booked through hospital B');
const okB = await tools.execute('callB', 'book_appointment', { doctor_id: 'dB', date: '2026-12-10', time: '09:00', patient_name: 'Meena' });
assert.equal(okB.booked, true);
assert.equal(bookedB.length, 1);
assert.equal(bookedA.length, 0, 'nothing reached hospital A');
console.log('OK calls: each hospital\'s callers hear and book only its own doctors');

/* 3. Each domain's connection: own HMS, built-in, or the default */
const domainsRepo = fakeRepo('domainId');
await domainsRepo.save({ domainId: A, domainCode: 'hospital', displayName: 'Hospital A', organizationName: 'Meenakshi Mission Hospital', industryType: 'healthcare', isActive: true });
await domainsRepo.save({ domainId: B, domainCode: 'city-hospital', displayName: 'Hospital B', organizationName: 'City Hospital', industryType: 'Hospital', isActive: true });
await domainsRepo.save({ domainId: '33333333-3333-3333-3333-333333333333', domainCode: 'banking', displayName: 'Bank', organizationName: 'Demo Bank', industryType: 'banking', isActive: true });
const rows = fakeRepo('domainId');
const integrations = new IntegrationsService(rows, domainsRepo, fakeAudit());
const adapters = new HmsAdapters(fakeService, patientsRepo, domainsRepo, integrations);
const adapterA = await adapters.forDomain(A);
assert.ok(adapterA instanceof DatabaseHmsAdapter && adapterA.domainId === A, 'no setting: built-in database, bound to hospital A');
assert.equal(await adapters.forDomain(A), adapterA, 'cached');
assert.deepEqual((await adapters.hospitals()).map((h) => h.organizationName).sort(), ['City Hospital', 'Meenakshi Mission Hospital'], 'reminders cover every hospital, not the bank');

const saved = await integrations.save(B, { provider: 'http', baseUrl: 'https://hms.cityhospital.example/ivr-api/', authType: 'api_key', apiKey: 'city-secret-key' }, 'root@platform.test');
assert.equal(saved.baseUrl, 'https://hms.cityhospital.example/ivr-api');
assert.equal(saved.hasApiKey, true);
assert.ok(!JSON.stringify(saved).includes('city-secret-key'), 'secrets are never returned');
assert.ok(!JSON.stringify(rows.all()).includes('city-secret-key'), 'secrets are stored encrypted');
const adapterB = await adapters.forDomain(B);
assert.ok(adapterB instanceof HttpHmsAdapter, 'hospital B uses its own HMS');
assert.ok((await adapters.forDomain(A)) instanceof DatabaseHmsAdapter, 'hospital A is unaffected');

// Keeping, replacing and clearing secrets.
await integrations.save(B, { provider: 'http', baseUrl: 'https://hms.cityhospital.example/v2', authType: 'api_key' }, 'root@platform.test');
assert.equal((await integrations.get(B)).hasApiKey, true, 'left out = kept');
assert.notEqual(await adapters.forDomain(B), adapterB, 'a saved change rebuilds the adapter');
await assert.rejects(integrations.save(B, { provider: 'http', baseUrl: 'https://hms.cityhospital.example/v2', authType: 'api_key', apiKey: '' }, 'root'), /API key is required/, 'cleared key with api_key auth is refused');
await assert.rejects(integrations.save(B, { provider: 'http', baseUrl: 'http://hms.cityhospital.example', authType: 'bearer', bearerToken: 't' }, 'root'), /https/);
await assert.rejects(integrations.save('44444444-4444-4444-4444-444444444444', { provider: 'builtin' }, 'root'), /Domain not found/);
await integrations.save(B, { provider: 'builtin' }, 'root');
const builtinB = await adapters.forDomain(B);
assert.ok(builtinB instanceof DatabaseHmsAdapter && builtinB.domainId === B, 'built-in: hospital B\'s own rows');
await integrations.remove(B);
assert.equal((await integrations.get(B)).source, 'default');
assert.deepEqual(connectionProblems({ baseUrl: 'https://x.example', authType: 'oauth2', clientId: 'c', timeoutMs: 1000, retries: 0 }), ['Token URL, client ID and client secret are required for OAuth2.']);
console.log('OK connections per domain: own HMS, built-in or default; saved changes apply at once');

/* 4. Secrets encryption */
const sealed = encryptSecrets({ apiKey: 'k1', clientSecret: 's1' });
assert.ok(!sealed.includes('k1') && sealed.startsWith('v1.'));
assert.deepEqual(decryptSecrets(sealed), { apiKey: 'k1', clientSecret: 's1' });
const [v, iv, tag, data] = sealed.split('.');
assert.throws(() => decryptSecrets([v, iv, tag, data.slice(0, -2) + (data.endsWith('A') ? 'B' : 'A')].join('.')), 'tampering is detected');
process.env.NODE_ENV = 'production';
await assert.rejects(integrations.save(A, { provider: 'http', baseUrl: 'https://hms.example', authType: 'api_key', apiKey: 'x' }, 'root'), /INTEGRATION_SECRETS_KEY/, 'production needs a dedicated key');
process.env.INTEGRATION_SECRETS_KEY = 'a-dedicated-integration-key-of-32-chars!!';
await integrations.save(A, { provider: 'http', baseUrl: 'https://hms.example', authType: 'api_key', apiKey: 'x' }, 'root');
assert.equal((await integrations.get(A)).hasApiKey, true);
await integrations.remove(A);
delete process.env.NODE_ENV;
delete process.env.INTEGRATION_SECRETS_KEY;
console.log('OK secrets: AES-256-GCM, tamper-evident, dedicated key required in production');

/* 5. Reminders run per hospital, each with its own name */
const reminderRows = (domain) => [{ appointmentId: `ap-${domain}`, appointmentCode: 'APT-20261203-REM001', appointmentDate: '2026-12-03', appointmentTime: '10:00', patientId: `p-${domain}`, patientName: 'Meena', phoneNumber: '+919123456780', doctorName: 'Dr. X', departmentName: 'Cardiology', smsOptIn: true }];
const reminderDirectory = {
  forDomain: async (domainId) => ({ listAppointmentsForReminders: async () => reminderRows(domainId) }),
  hospitals: async () => [
    { domainId: A, organizationName: 'Meenakshi Mission Hospital' },
    { domainId: B, organizationName: 'City Hospital' },
  ],
};
const log = fakeRepo('notificationId');
const reminders = new RemindersService(log, reminderDirectory, { toE164: (n) => n, isConfigured: true, channel: 'sms' }, fakeAudit());
await reminders.schedule(new Date('2026-12-02T10:00:00Z'));
const queued = log.all().filter((row) => row.status === 'queued' || row.status === 'skipped');
const forB = queued.find((row) => row.domainId === B);
assert.ok(forB && forB.body.includes('City Hospital'), 'hospital B\'s reminder carries its own name');
assert.ok(queued.find((row) => row.domainId === A).body.includes('Meenakshi'), 'and hospital A its own');
const listed = await as('hospital_admin', B, () => reminders.list());
assert.ok(listed.length && listed.every((row) => row.domainId === B), 'staff see their own hospital\'s reminders only');
console.log('OK reminders: per hospital, own name, own staff');

/* 6. Hospital Workspace: staff stay inside their hospital */
const seen = [];
const workspaceService = {
  listDoctors: async (departmentId, domainId) => (seen.push(['doctors', domainId]), []),
  createPatient: async (payload, domainId) => (seen.push(['patient', domainId]), { patientId: 'np' }),
  appointmentDomainId: async () => A,
  doctorDomainId: async () => A,
  cancelAppointment: async () => ({ cancelled: true }),
  listAppointments: async (filters) => (seen.push(['appointments', filters.domainId]), []),
};
const cache = { getOrSet: async (key, factory) => factory(), invalidatePrefix: () => undefined };
const workspace = new HospitalController(workspaceService, cache, {}, undefined, domainsRepo);
await as('hospital_admin', B, () => workspace.listDoctors(undefined, A));
assert.deepEqual(seen.at(-1), ['doctors', B], 'a hospital user cannot ask for another hospital');
await as('hospital_admin', B, () => workspace.listAppointments(undefined, undefined, undefined, undefined, undefined, A));
assert.deepEqual(seen.at(-1), ['appointments', B]);
await as('hospital_admin', B, () => workspace.createPatient({ fullName: 'New', phoneNumber: '9000000001' }, A));
assert.deepEqual(seen.at(-1), ['patient', B], 'new patients join the user\'s own hospital');
await assert.rejects(as('hospital_admin', B, () => workspace.cancelAppointment('ap-1')), /Appointment not found/, 'another hospital\'s booking does not exist for them');
await as('super_admin', null, () => workspace.listDoctors(undefined, undefined));
assert.deepEqual(seen.at(-1), ['doctors', null], 'super admin sees every hospital');
await assert.rejects(as('super_admin', null, () => workspace.createPatient({ fullName: 'X', phoneNumber: '9000000002' })), /Choose the hospital/, 'two hospitals: the super admin must pick one');
assert.equal((await as('super_admin', null, () => workspace.cancelAppointment('ap-1'))).cancelled, true);
console.log('OK Hospital Workspace: own hospital only; super admin across hospitals');

console.log('\nAll domain data checks passed.');
