/**
 * Phase 7 — appointment reminders and outbound notifications.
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
process.env.VALIDATE_TWILIO_SIGNATURE = 'false';

const reminders = load('modules/hospital/reminders.service.js');
const { RemindersService, reminderSettings, appointmentInstant, quietHoursEnd } = reminders;
const { renderTemplate, optOutIntent } = load('modules/notifications/notification-templates.js');
const { SmsService } = load('modules/notifications/sms.service.js');
const { NotificationsController } = load('modules/telephony/notifications.controller.js');

/* 1. Settings, time maths, templates */
const settings = reminderSettings({ REMINDERS_ENABLED: 'true', REMINDER_OFFSETS_HOURS: '2, 24, 24, x', REMINDER_QUIET_HOURS: '21-8', HOSPITAL_NAME: 'City Hospital' });
assert.deepEqual(settings.offsetsHours, [24, 2]);
assert.equal(settings.utcOffsetMinutes, 330);
assert.equal(settings.enabled, true);
assert.equal(reminderSettings({}).enabled, false, 'reminders are off unless enabled');
assert.equal(appointmentInstant('2026-12-01', '10:30', 330).toISOString(), '2026-12-01T05:00:00.000Z');
// 23:00 IST is quiet; next allowed 08:00 IST = 02:30 UTC next day
assert.equal(quietHoursEnd(new Date('2026-11-30T17:30:00Z'), settings).toISOString(), '2026-12-01T02:30:00.000Z');
assert.equal(quietHoursEnd(new Date('2026-11-30T06:30:00Z'), settings), null, 'noon is not quiet');
const rendered = renderTemplate('appointment_reminder', { org: 'City Hospital', doctor: 'Dr. Kumar', department: 'Cardiology', date: '2026-12-01', time: '10:30', ref: 'AB12CD' });
assert.match(rendered.body, /^City Hospital: reminder of your appointment with Dr\. Kumar \(Cardiology\) on 2026-12-01 at 10:30\. Ref AB12CD\./);
assert.match(rendered.body, /Reply STOP/);
assert.equal(rendered.dltTemplateId, null);
process.env.NOTIFY_DLT_TEMPLATE_APPOINTMENT_REMINDER = '1107160000000000001';
process.env.NOTIFY_TEMPLATE_APPOINTMENT_REMINDER = 'Dear patient, appointment {date} {time} Ref {ref} -{org}';
const approved = renderTemplate('appointment_reminder', { org: 'CH', date: 'd', time: 't', ref: 'R' });
assert.equal(approved.body, 'Dear patient, appointment d t Ref R -CH', 'approved DLT text used verbatim');
assert.equal(approved.dltTemplateId, '1107160000000000001');
delete process.env.NOTIFY_TEMPLATE_APPOINTMENT_REMINDER;
assert.equal(optOutIntent('STOP'), 'stop');
assert.equal(optOutIntent('நிறுத்து'), 'stop');
assert.equal(optOutIntent('start'), 'start');
assert.equal(optOutIntent('stopped by later'), null);
assert.equal(optOutIntent('hello'), null);
console.log('OK settings, time zone, quiet hours, templates, STOP/START words');

/* 2. DLT gate in the SMS service */
process.env.TWILIO_ACCOUNT_SID = 'AC' + '0'.repeat(32);
process.env.TWILIO_AUTH_TOKEN = 'token';
process.env.TWILIO_SMS_FROM = '+14155550100';
const sentRequests = [];
globalThis.fetch = async (url, init) => {
  sentRequests.push({ url, body: String(init.body) });
  return new Response(JSON.stringify({ sid: 'SM' + 'a'.repeat(32) }), { status: 201 });
};
const sms = new SmsService();
process.env.SMS_REQUIRE_DLT = 'true';
assert.equal((await sms.send('9876543210', 'hi', { templateKey: 'lab_otp' })).status, 'skipped', 'no DLT id → not sent');
assert.equal(sentRequests.length, 0);
const ok = await sms.send('9876543210', 'hi', { templateKey: 'appointment_reminder', statusCallback: 'https://ivr.test/api/notifications/sms/status' });
assert.equal(ok.status, 'sent');
assert.match(sentRequests[0].body, /StatusCallback=https%3A%2F%2Fivr\.test%2Fapi%2Fnotifications%2Fsms%2Fstatus/);
delete process.env.SMS_REQUIRE_DLT;
console.log('OK SMS: DLT template gate, delivery status callback');

/* 3. Scheduling */
const NOW = new Date('2026-11-30T06:30:00Z'); // 12:00 IST
function rowAt(hoursAhead, extra = {}) {
  const local = new Date(NOW.getTime() + 330 * 60_000 + hoursAhead * 3_600_000);
  return {
    appointmentId: extra.appointmentId ?? `a-${hoursAhead}`,
    appointmentCode: 'APT-0000AB12CD',
    appointmentDate: local.toISOString().slice(0, 10),
    appointmentTime: local.toISOString().slice(11, 16),
    patientId: 'p1',
    patientName: 'Lakshmi',
    phoneNumber: '9876543210',
    doctorName: 'Dr. Kumar',
    departmentName: 'Cardiology',
    smsOptIn: true,
    voiceOptIn: false,
    ...extra,
  };
}
function setup(rows, smsImpl) {
  const log = fakeRepo('notificationId');
  const queries = [];
  log.query = async (sql, params) => (queries.push({ sql, params }), []);
  const hms = { listAppointmentsForReminders: async () => rows, findPatientByPhone: async () => ({ patientId: 'p1' }) };
  const smsFake = {
    toE164: (value) => (String(value).replace(/\D/g, '').length >= 10 ? '+91' + String(value).replace(/\D/g, '').slice(-10) : null),
    send: smsImpl ?? (async () => ({ status: 'sent', sid: 'SM1', to: '+919876543210' })),
  };
  const service = new RemindersService(log, hms, smsFake, fakeAudit());
  return { log, queries, service };
}

let s = setup([rowAt(30), rowAt(20), rowAt(1), rowAt(0.1), rowAt(5, { smsOptIn: false, appointmentId: 'opted-out' }), rowAt(6, { phoneNumber: '123', appointmentId: 'bad-phone' })]);
assert.equal(await s.service.schedule(NOW, settings), 2);
const byAppt = (id) => s.log.all().filter((row) => row.appointmentId === id);
assert.equal(byAppt('a-30').length, 0, '30 h away: nothing due yet');
assert.deepEqual(byAppt('a-20').map((row) => [row.dedupeKey.split(':')[3], row.status]), [['24h', 'queued']]);
assert.deepEqual(
  byAppt('a-1').map((row) => [row.dedupeKey.split(':')[3], row.status]).sort(),
  [['24h', 'skipped'], ['2h', 'queued']],
  'only the nearest due reminder is sent',
);
assert.equal(byAppt('a-0.1').length, 0, 'no reminder minutes before the appointment');
assert.equal(byAppt('opted-out')[0].status, 'skipped');
assert.equal(byAppt('opted-out')[0].statusReason, 'patient opted out');
assert.equal(byAppt('bad-phone')[0].status, 'skipped');
const before = s.log.all().length;
assert.equal(await s.service.schedule(NOW, settings), 0);
assert.equal(s.log.all().length, before, 'running again creates no duplicates');
const rescheduled = setup([rowAt(20, { appointmentId: 'a-20', appointmentTime: '06:30' })]);
await rescheduled.log.save({ ...s.log.all().find((row) => row.appointmentId === 'a-20') });
assert.equal(await rescheduled.service.schedule(NOW, settings), 1, 'a rescheduled appointment gets a new reminder');
console.log('OK scheduling: offsets, nearest only, no duplicates, opt-out, bad numbers, reschedules');

const night = new Date('2026-11-30T17:30:00Z'); // 23:00 IST
s = setup([rowAt(11 + 0, { appointmentId: 'morning', appointmentDate: '2026-12-01', appointmentTime: '10:00' }), rowAt(0, { appointmentId: 'early', appointmentDate: '2026-12-01', appointmentTime: '08:05' })]);
await s.service.schedule(night, settings);
const morning = s.log.all().find((row) => row.appointmentId === 'morning');
assert.equal(morning.status, 'queued');
assert.equal(morning.nextAttemptAt.toISOString(), '2026-12-01T02:30:00.000Z', 'held until 08:00');
assert.equal(s.log.all().find((row) => row.appointmentId === 'early').status, 'skipped', 'quiet hours would end too close to the appointment');
console.log('OK quiet hours');

/* 4. Sending, retries, delivery receipts */
let attempts = 0;
s = setup([rowAt(20)], async () => (++attempts < 3 ? { status: 'failed', error: 'Twilio 500' } : { status: 'sent', sid: 'SM' + 'b'.repeat(32), to: '+919876543210' }));
await s.service.schedule(NOW, settings);
const id = s.log.all()[0].notificationId;
assert.equal(await s.service.processDue(NOW, settings), 1);
let row = await s.log.findOne({ where: { notificationId: id } });
assert.equal(row.status, 'queued');
assert.equal(row.attempts, 1);
assert.equal(row.nextAttemptAt.getTime(), NOW.getTime() + 5 * 60_000, 'retry after 5 minutes');
assert.equal(await s.service.processDue(NOW, settings), 0, 'not due before the backoff');
await s.service.processDue(new Date(NOW.getTime() + 5 * 60_000), settings);
row = await s.log.findOne({ where: { notificationId: id } });
assert.equal(row.attempts, 2);
await s.service.processDue(new Date(NOW.getTime() + 30 * 60_000), settings);
row = await s.log.findOne({ where: { notificationId: id } });
assert.equal(row.status, 'sent');
assert.equal(row.providerSid, 'SM' + 'b'.repeat(32));
await s.service.onDeliveryStatus('SM' + 'b'.repeat(32), 'delivered');
assert.equal((await s.log.findOne({ where: { notificationId: id } })).status, 'delivered');

s = setup([rowAt(20)], async () => ({ status: 'failed', error: 'Twilio 500' }));
await s.service.schedule(NOW, settings);
for (let i = 0; i < 5; i += 1) await s.service.processDue(new Date(NOW.getTime() + i * 3_600_000), settings);
assert.equal(s.log.all()[0].status, 'failed', 'gives up after max attempts');
assert.equal(s.log.all()[0].attempts, 3);

s = setup([rowAt(20)], async () => ({ status: 'skipped', reason: 'No approved DLT template' }));
await s.service.schedule(NOW, settings);
await s.service.processDue(NOW, settings);
assert.equal(s.log.all()[0].status, 'skipped', 'DLT refusal is permanent, not retried');

s = setup([rowAt(20)]);
await s.service.schedule(NOW, settings);
await s.log.update({}, { status: 'sending' });
assert.equal(await s.service.processDue(NOW, settings), 0, 'a row claimed elsewhere is not sent twice');
console.log('OK sending: retries with backoff, max attempts, permanent skips, delivery receipts, claim');

/* 5. Voice reminders and opt-out */
s = setup([rowAt(20, { voiceOptIn: true })]);
const calls = [];
s.service.useVoiceCaller(async (to, notificationId) => (calls.push([to, notificationId]), { ok: true, sid: 'CA1' }));
await s.service.schedule(NOW, { ...settings, voiceEnabled: true });
assert.deepEqual(s.log.all().map((row) => row.channel).sort(), ['sms', 'voice']);
await s.service.processDue(NOW, settings);
assert.equal(calls.length, 1);
assert.equal(calls[0][0], '+919876543210');

assert.equal(await s.service.onInboundSms('+919876543210', 'STOP'), 'stop');
assert.match(s.queries[0].sql, /SmsOptIn = @0/);
assert.deepEqual(s.queries[0].params, [0, '%9876543210']);
assert.match(s.queries[1].sql, /Status = 'skipped'/, 'queued reminders cancelled on STOP');
assert.equal(await s.service.onInboundSms('+919876543210', 'Thanks'), null);
const controller = new NotificationsController(s.service, { assertWebhook() {}, placeCall: async () => ({ ok: true, sid: 'x' }) }, { baseUrl: () => 'https://ivr.test' });
assert.match(await controller.smsInbound({ headers: {} }, { From: '+919876543210', Body: 'stop' }), /<Message>You will no longer receive/);
assert.equal(await controller.smsInbound({ headers: {} }, { From: '+919876543210', Body: 'ok' }), '<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
const list = await s.service.list();
assert.ok(list.every((item) => !item.toNumber || item.toNumber.includes('*')), 'numbers masked in the staff list');
console.log('OK voice reminders, STOP/START opt-out, masked list');

console.log('\nAll notification checks passed.');
