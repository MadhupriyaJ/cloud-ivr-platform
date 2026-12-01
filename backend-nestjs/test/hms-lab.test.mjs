/**
 * Phase 6 — HMS adapter layer and lab report security.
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

const { HttpHmsAdapter, httpHmsConfigProblems, idempotencyKey } = load('modules/hospital/hms/http-hms.adapter.js');
const { DatabaseHmsAdapter } = load('modules/hospital/hms/database-hms.adapter.js');
const { HmsError } = load('modules/hospital/hms/hms.types.js');
const { LabReportAccessService } = load('modules/hospital/lab-report-access.service.js');
const { HospitalToolsService } = load('modules/hospital/hospital-tools.service.js');
const { ReportsController } = load('modules/hospital/reports.controller.js');
const { RateLimiterService } = load('common/rate-limiter.js');

/* 1. HTTP HMS adapter */
function fakeFetch(script) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, headers: init.headers });
    const next = script.shift();
    if (!next) throw new Error('unexpected call ' + url);
    if (next.throw) throw next.throw;
    return new Response(next.body === undefined ? null : JSON.stringify(next.body), { status: next.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  fn.calls = calls;
  return fn;
}
const baseConfig = { baseUrl: 'https://hms.test/api', authType: 'api_key', apiKey: 'secret-key', apiKeyHeader: 'X-Api-Key', timeoutMs: 1000, retries: 2 };
const noSleep = async () => undefined;

let fetchFn = fakeFetch([{ body: [{ id: 'd1', name: 'Dr. Kumar', department: 'Cardiology', departmentId: 'c1', specialization: 'Heart', consultationFee: '500' }] }]);
let hms = new HttpHmsAdapter(baseConfig, fetchFn, noSleep);
const doctors = await hms.listDoctors();
assert.deepEqual(doctors[0], { doctorId: 'd1', doctorName: 'Dr. Kumar', departmentId: 'c1', departmentName: 'Cardiology', specialization: 'Heart', consultationFee: 500 });
assert.equal(fetchFn.calls[0].headers['X-Api-Key'], 'secret-key');
assert.equal(fetchFn.calls[0].url, 'https://hms.test/api/doctors');

fetchFn = fakeFetch([{ status: 503 }, { status: 502 }, { body: [] }]);
hms = new HttpHmsAdapter(baseConfig, fetchFn, noSleep);
assert.deepEqual(await hms.listDoctors(), []);
assert.equal(fetchFn.calls.length, 3, 'reads retried on 5xx');

fetchFn = fakeFetch([{ status: 503 }, { status: 503 }, { status: 503 }]);
hms = new HttpHmsAdapter(baseConfig, fetchFn, noSleep);
await assert.rejects(hms.listDoctors(), (error) => error instanceof HmsError && error.kind === 'unavailable');

fetchFn = fakeFetch([{ throw: Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }, { body: [] }]);
hms = new HttpHmsAdapter(baseConfig, fetchFn, noSleep);
assert.deepEqual(await hms.listDoctors(), [], 'timeouts are retried');

fetchFn = fakeFetch([{ status: 401 }]);
hms = new HttpHmsAdapter(baseConfig, fetchFn, noSleep);
await assert.rejects(hms.listDoctors(), (error) => error.kind === 'auth');
assert.equal(fetchFn.calls.length, 1, 'auth errors are not retried');

fetchFn = fakeFetch([{ body: [{ id: 'd1' }] }]);
hms = new HttpHmsAdapter(baseConfig, fetchFn, noSleep);
await assert.rejects(hms.listDoctors(), (error) => error.kind === 'bad_response', 'malformed response rejected');

const booking = { patientId: 'p1', doctorId: 'd1', departmentId: 'c1', appointmentDate: '2026-12-02', appointmentTime: '10:30', idempotencyKey: 'key-123' };
fetchFn = fakeFetch([{ status: 503 }, { body: { id: 'a1', code: 'APT-000123', date: '2026-12-02', time: '10:30' } }]);
hms = new HttpHmsAdapter(baseConfig, fetchFn, noSleep);
const appointment = await hms.createAppointment(booking);
assert.equal(appointment.appointmentCode, 'APT-000123');
assert.equal(fetchFn.calls.length, 2);
assert.equal(fetchFn.calls[0].headers['Idempotency-Key'], 'key-123');
assert.equal(fetchFn.calls[1].headers['Idempotency-Key'], 'key-123', 'retried write carries the same key');

fetchFn = fakeFetch([{ status: 409 }]);
hms = new HttpHmsAdapter(baseConfig, fetchFn, noSleep);
await assert.rejects(hms.createAppointment(booking), (error) => error.kind === 'conflict');
assert.equal(fetchFn.calls.length, 1, 'conflict is not retried');
await assert.rejects(hms.createAppointment({ ...booking, appointmentDate: 'tomorrow' }), (error) => error.kind === 'invalid_request', 'validated before sending');

fetchFn = fakeFetch([{ body: { access_token: 'tok-1', expires_in: 3600 } }, { body: [] }, { body: [] }]);
hms = new HttpHmsAdapter({ ...baseConfig, authType: 'oauth2', tokenUrl: 'https://login.test/token', clientId: 'id', clientSecret: 'secret' }, fetchFn, noSleep);
await hms.listDoctors();
await hms.listDoctors();
assert.equal(fetchFn.calls.filter((call) => call.url === 'https://login.test/token').length, 1, 'OAuth token cached');
assert.equal(fetchFn.calls[1].headers.Authorization, 'Bearer tok-1');

assert.deepEqual(httpHmsConfigProblems(baseConfig), []);
assert.ok(httpHmsConfigProblems({ ...baseConfig, baseUrl: 'http://hms.example.com' }).length, 'plain http refused');
assert.ok(httpHmsConfigProblems({ ...baseConfig, apiKey: '' }).length);
const health = await new HttpHmsAdapter({ ...baseConfig, apiKey: '' }, fakeFetch([]), noSleep).health();
assert.equal(health.ok, false);
fetchFn = fakeFetch([{ status: 404 }]);
assert.equal(await new HttpHmsAdapter(baseConfig, fetchFn, noSleep).getPatient('x'), null);
assert.equal(idempotencyKey('a', 'b'), idempotencyKey('a', 'b'));
assert.notEqual(idempotencyKey('a', 'b'), idempotencyKey('a', 'c'));
console.log('OK HTTP HMS adapter: auth, retries, timeouts, idempotency, error mapping, validation, OAuth cache, health');

/* 2. Database adapter idempotency */
let created = 0;
const dbHms = new DatabaseHmsAdapter({ createAppointment: async () => ({ appointmentId: `a${++created}`, appointmentCode: 'APT-1' }) }, {});
const first = await dbHms.createAppointment({ ...booking, idempotencyKey: 'same' });
const second = await dbHms.createAppointment({ ...booking, idempotencyKey: 'same' });
assert.equal(created, 1, 'same key → one booking');
assert.equal(first, second);
await dbHms.createAppointment({ ...booking, idempotencyKey: 'other' });
assert.equal(created, 2);
console.log('OK database adapter booking idempotency');

/* 3. Lab reports over the voice channel: status only */
const patient = { patientId: 'p1', patientCode: 'PAT-1', fullName: 'Lakshmi Ramesh', phoneNumber: '+919876543210', dateOfBirth: '1990-05-14' };
const fakeHms = {
  provider: 'fake',
  findPatientByPhone: async () => patient,
  getPatient: async () => patient,
  listUpcomingAppointmentsForPatient: async () => [],
  getLabReports: async () => [
    { testName: 'HbA1c', reportStatus: 'ready', resultSummary: 'HbA1c 9.1% (high)', reportDate: '2026-11-28' },
    { testName: 'Lipid <b>profile</b>', reportStatus: 'pending', resultSummary: 'LDL 190', reportDate: null },
  ],
};
const smsSent = [];
const sms = { isConfigured: true, send: async (to, body) => (smsSent.push({ to, body }), { status: 'sent', sid: 'SM1', to }) };
const otps = fakeRepo('challengeId');
const links = fakeRepo('linkId');
const audit = fakeAudit();
const access = new LabReportAccessService(otps, links, fakeHms, sms, audit, new RateLimiterService());
const tools = new HospitalToolsService({}, sms, {}, fakeAudit(), fakeHms, access);
tools.startSession('call-1', { callerPhone: '+919876543210', conversationId: '6a6f1d1e-1111-4222-8333-944455556666', organizationName: 'Test Hospital' });
assert.equal((await tools.execute('call-1', 'get_lab_reports', {})).needs_verification, true, 'unverified caller gets nothing');
await tools.execute('call-1', 'verify_patient', { date_of_birth: '1990-05-14' });
const reports = await tools.execute('call-1', 'get_lab_reports', {});
const spoken = JSON.stringify(reports);
assert.ok(!spoken.includes('9.1') && !spoken.includes('LDL'), 'no result values reach the voice model');
assert.equal(reports.reports[0].report_ready, true);
assert.equal(reports.reports[1].report_ready, false);
assert.match(reports.message, /request_report_otp/);
assert.ok(tools.definitions().some((tool) => tool.name === 'request_report_otp'));
assert.ok(!new HospitalToolsService({}, { isConfigured: false }, {}, undefined, fakeHms, access).definitions().some((tool) => tool.name.includes('report_otp')), 'no SMS → no OTP tools');
assert.match(tools.instructions(), /Never read or guess results/);
console.log('OK lab report status only over voice; OTP tools gated on SMS');

/* 4. OTP → secure link */
process.env.PUBLIC_APP_URL = 'https://ivr.test';
const otpResult = await tools.execute('call-1', 'request_report_otp', {});
assert.equal(otpResult.otp_sent, true);
const code = smsSent.at(-1).body.match(/^(\d{6})/)[1];
assert.equal(smsSent.at(-1).to, '+919876543210', 'sent to the registered mobile');
assert.ok(!JSON.stringify(otps.all()).includes(code), 'only a keyed hash of the code is stored');
assert.equal((await tools.execute('call-1', 'request_report_otp', {})).rate_limited, true, 'second code within 30 s refused');
const wrongCode = code === '000000' ? '111111' : '000000';
assert.equal((await tools.execute('call-1', 'verify_report_otp', { code: wrongCode })).attempts_left, 2);
const verified = await tools.execute('call-1', 'verify_report_otp', { code: code.split('').join(' ') });
assert.equal(verified.link_sent, true, 'spoken digits with spaces accepted');
const link = smsSent.at(-1).body.match(/(https:\/\/ivr\.test\/api\/reports\/view\/\S+)/)[1];
const token = link.split('/').pop();
assert.ok(!JSON.stringify(links.all()).includes(token), 'only the token hash is stored');
assert.equal((await tools.execute('call-1', 'verify_report_otp', { code })).expired, true, 'a code works once');
console.log('OK OTP: registered mobile, hashed, rate limited, attempts, single use → link texted');

/* 5. Report page */
assert.deepEqual(await access.view(token), { state: 'ask_dob' }, 'date of birth asked first');
assert.deepEqual(await access.view(token, '1991-01-01'), { state: 'wrong_dob', attemptsLeft: 4 });
const page = await access.view(token, '1990-05-14');
assert.equal(page.state, 'reports');
assert.equal(page.reports[0].result, 'HbA1c 9.1% (high)');
assert.equal(page.reports[1].result, null, 'unfinished report shows no value');
await access.view(token, '1990-05-14');
await access.view(token, '1990-05-14');
assert.deepEqual(await access.view(token, '1990-05-14'), { state: 'invalid' }, 'view limit');
assert.deepEqual(await access.view('x'.repeat(43)), { state: 'invalid' });
const expiredToken = 'e'.repeat(43);
await links.save({ tokenHash: require('node:crypto').createHash('sha256').update(expiredToken).digest('hex'), patientId: 'p1', patientCode: 'PAT-1', expiresAt: new Date(Date.now() - 1000), maxViews: 3, viewCount: 0, failedChecks: 0, revokedAt: null });
assert.deepEqual(await access.view(expiredToken, '1990-05-14'), { state: 'invalid' }, 'expired link');
assert.ok(audit.events.some((e) => e.action === 'lab_report.view' && (e.outcome ?? 'success') === 'success'));
assert.ok(audit.events.some((e) => e.action === 'lab_report.view' && e.outcome === 'denied'));
assert.ok(audit.events.some((e) => e.action === 'lab_report.link_sent'));

// HTML is escaped and locked down
const headers = {};
let status = 200;
let html = '';
const response = { setHeader: (k, v) => (headers[k] = v), type: () => undefined, status: (s) => ((status = s), response), send: (body) => (html = body) };
const freshLinks = fakeRepo('linkId');
const access2 = new LabReportAccessService(fakeRepo('challengeId'), freshLinks, { ...fakeHms, getPatient: async () => ({ ...patient, dateOfBirth: null }) }, sms, fakeAudit(), new RateLimiterService());
const token2 = 'z'.repeat(43);
await freshLinks.save({ tokenHash: require('node:crypto').createHash('sha256').update(token2).digest('hex'), patientId: 'p1', patientCode: 'PAT-1', expiresAt: new Date(Date.now() + 3600_000), maxViews: 3, viewCount: 0, failedChecks: 0, revokedAt: null });
await new ReportsController(access2, new RateLimiterService()).show(token2, { headers: {}, socket: { remoteAddress: '1.2.3.4' } }, response);
assert.equal(status, 200);
assert.match(html, /Lipid &lt;b&gt;profile&lt;\/b&gt;/, 'test names escaped');
assert.match(headers['Content-Security-Policy'], /default-src 'none'/);
assert.equal(headers['Cache-Control'], 'no-store');
await new ReportsController(access2, new RateLimiterService()).show('bad', { headers: {}, socket: { remoteAddress: '1.2.3.4' } }, response);
assert.equal(status, 404);
console.log('OK report page: DOB check, view limit, expiry, escaping, CSP, audit');

console.log('\nAll HMS and lab report security checks passed.');
