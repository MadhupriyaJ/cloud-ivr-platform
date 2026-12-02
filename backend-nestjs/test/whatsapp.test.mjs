/**
 * WhatsApp channel: MESSAGING_CHANNEL=whatsapp sends approved templates through
 * the WhatsApp Cloud API; SMS stays the fallback channel for later (DLT).
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeAudit, fakeRepo } from './helpers/fakes.mjs';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const DIST = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const load = (path) => require(`${DIST}/${path}`);

process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-1234567890';
const { SmsService } = load('modules/notifications/sms.service.js');
const { WhatsAppService, providerRef } = load('modules/notifications/whatsapp.service.js');
const { MESSAGE_TEMPLATES, templateParams } = load('modules/notifications/notification-templates.js');
const { RemindersService } = load('modules/hospital/reminders.service.js');
const { HospitalToolsService } = load('modules/hospital/hospital-tools.service.js');

const requests = [];
let reply = () => new Response(JSON.stringify({ messages: [{ id: 'wamid.HBgMOTE5MTIzNDU2Nzg' }] }), { status: 200 });
globalThis.fetch = async (url, init) => {
  requests.push({ url: String(url), headers: init.headers, body: JSON.parse(String(init.body)) });
  return reply();
};

/* 1. Channel switch */
const whatsapp = new WhatsAppService();
const messaging = new SmsService(undefined, whatsapp);
assert.equal(messaging.channel, 'sms', 'SMS unless WhatsApp is chosen');
process.env.MESSAGING_CHANNEL = 'whatsapp';
assert.equal(messaging.channel, 'whatsapp');
assert.equal(messaging.channelLabel, 'WhatsApp');
assert.equal(messaging.isConfigured, false, 'not configured without token and number id');
const vars = { org: 'City Hospital', patient: 'Meena Ramesh', doctor: 'Dr. M. Sampathkumar', department: 'Cardiology', date: '2026-12-03', time: '09:00', ref: '39C82E' };
assert.equal((await messaging.send('9123456780', 'text', { templateKey: 'booking_confirmed', vars })).status, 'skipped');
assert.equal(requests.length, 0);
process.env.WHATSAPP_ACCESS_TOKEN = 'EAAtest';
process.env.WHATSAPP_PHONE_NUMBER_ID = '123456789012345';
assert.equal(messaging.isConfigured, true);
process.env.SMS_REQUIRE_DLT = 'true';
assert.equal(messaging.requiresDlt, false, 'DLT is an SMS rule, not a WhatsApp one');
console.log('OK channel switch: MESSAGING_CHANNEL=whatsapp, SMS otherwise');

/* 2. Template messages */
const sent = await messaging.send('91234 56780', 'SMS text is not used on WhatsApp', { templateKey: 'booking_confirmed', vars });
assert.equal(sent.status, 'sent');
assert.equal(sent.sid, 'wamid.HBgMOTE5MTIzNDU2Nzg');
const call = requests.at(-1);
assert.equal(call.url, 'https://graph.facebook.com/v21.0/123456789012345/messages');
assert.equal(call.headers.Authorization, 'Bearer EAAtest');
assert.equal(call.body.to, '919123456780', 'E.164 without +');
assert.equal(call.body.type, 'template');
assert.equal(call.body.template.name, 'booking_confirmed');
assert.deepEqual(call.body.template.language, { code: 'en' });
assert.deepEqual(
  call.body.template.components[0].parameters.map((p) => p.text),
  ['City Hospital', 'Meena Ramesh', 'Dr. M. Sampathkumar', 'Cardiology', '2026-12-03', '09:00', '39C82E'],
  'values in template order',
);
process.env.WHATSAPP_TEMPLATE_BOOKING_CONFIRMED = 'mmhrc_booking_v2';
process.env.WHATSAPP_TEMPLATE_LANGUAGE = 'ta';
await messaging.send('9123456780', 'x', { templateKey: 'booking_confirmed', vars });
assert.equal(requests.at(-1).body.template.name, 'mmhrc_booking_v2', 'approved template name from env');
assert.deepEqual(requests.at(-1).body.template.language, { code: 'ta' });
delete process.env.WHATSAPP_TEMPLATE_BOOKING_CONFIRMED;
delete process.env.WHATSAPP_TEMPLATE_LANGUAGE;

// OTP: authentication template, the code also on the copy-code button.
await messaging.send('9123456780', 'x', { templateKey: 'lab_otp', vars: { code: '482913' } });
assert.deepEqual(requests.at(-1).body.template.components, [
  { type: 'body', parameters: [{ type: 'text', text: '482913' }] },
  { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '482913' }] },
]);

// A missing value or unknown template: not sent (Meta would reject it).
const before = requests.length;
assert.equal((await messaging.send('9123456780', 'x', { templateKey: 'booking_confirmed', vars: { ...vars, patient: '' } })).status, 'skipped');
assert.equal((await messaging.send('9123456780', 'x', { templateKey: 'general' })).status, 'skipped');
assert.equal((await messaging.send('12345', 'x', { templateKey: 'lab_otp', vars: { code: '1' } })).status, 'skipped', 'invalid number');
assert.equal(requests.length, before);
assert.deepEqual(templateParams('lab_link', { hours: 24, link: 'https://x/y\nz' }), ['24', 'https://x/y z'], 'no new lines in values');
for (const [key, spec] of Object.entries(MESSAGE_TEMPLATES)) {
  const placeholders = [...spec.whatsappText.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
  assert.equal(Math.max(...placeholders), spec.params.length, `${key}: text and values agree`);
}

// Meta errors are reported, not thrown.
reply = () => new Response(JSON.stringify({ error: { code: 132001, message: 'Template name does not exist in the translation' } }), { status: 404 });
const failed = await messaging.send('9123456780', 'x', { templateKey: 'booking_confirmed', vars });
assert.equal(failed.status, 'failed');
assert.match(failed.error, /Template name does not exist/);
reply = () => new Response(JSON.stringify({ messages: [{ id: 'wamid.' + 'A'.repeat(80) }] }), { status: 200 });
const long = await messaging.send('9123456780', 'x', { templateKey: 'booking_confirmed', vars });
assert.ok(long.sid.length <= 64 && long.sid === providerRef('wamid.' + 'A'.repeat(80)), 'long ids fit ProviderSid');
reply = () => new Response(JSON.stringify({ messages: [{ id: 'wamid.HBgMOTE5MTIzNDU2Nzg' }] }), { status: 200 });
console.log('OK WhatsApp templates: values in order, OTP button, env names, errors, long ids');

/* 3. Tracked sends (booking confirmations) record the channel and values */
const log = fakeRepo('notificationId');
const notifier = new RemindersService(log, {}, messaging, fakeAudit());
const status = await notifier.sendTracked({ type: 'booking_confirmed', dedupeKey: 'booking_confirmation:x1', to: '9123456780', body: 'SMS text', vars, appointmentId: 'x1' });
assert.equal(status, 'sent');
const row = log.all().find((item) => item.dedupeKey === 'booking_confirmation:x1');
assert.equal(row.channel, 'whatsapp');
assert.equal(row.dltTemplateId, null);
assert.equal(row.providerSid, 'wamid.HBgMOTE5MTIzNDU2Nzg');
assert.equal(await notifier.sendTracked({ type: 'booking_confirmed', dedupeKey: 'booking_confirmation:x1', to: '9123456780', body: 'x', vars }), 'already_sent');
await notifier.onDeliveryStatus('wamid.HBgMOTE5MTIzNDU2Nzg', 'delivered');
assert.equal(log.all().find((item) => item.dedupeKey === 'booking_confirmation:x1').status, 'delivered', 'receipt matched by message id');
console.log('OK tracked WhatsApp messages: channel, no DLT id, at most once, delivery receipts');

/* 4. The IVR books and confirms on WhatsApp, and says WhatsApp */
const appts = [];
const hms = {
  findPatientsByPhone: async () => [{ patientId: 'p1', patientCode: 'PAT-1', fullName: 'Meena Ramesh', phoneNumber: '+919123456780', dateOfBirth: null }],
  findPatientByPhone: async () => null,
  listDoctors: async () => [{ doctorId: 'dS', doctorName: 'Dr. M. Sampathkumar', departmentId: 'c', departmentName: 'Cardiology' }],
  listUpcomingAppointmentsForPatient: async () => [],
  findConflictingAppointment: async () => null,
  createAppointment: async (input) => {
    const created = { ...input, appointmentId: 'w1', appointmentCode: 'APT-20261203-WA00T1' };
    appts.push(created);
    return created;
  },
};
const tools = new HospitalToolsService({}, messaging, {}, fakeAudit(), hms, undefined, undefined, notifier);
tools.startSession('wa', { conversationId: 'cw', organizationName: 'Meenakshi Mission Hospital' });
await tools.execute('wa', 'verify_patient', { phone_number: '9123456780' });
const booked = await tools.execute('wa', 'book_appointment', { doctor_id: 'dS', date: '2026-12-03', time: '09:00', patient_name: 'Meena' });
assert.equal(booked.booked, true);
assert.equal(booked.sms_sent, true);
const confirmation = requests.at(-1).body.template;
assert.equal(confirmation.name, 'booking_confirmed');
assert.deepEqual(confirmation.components[0].parameters.map((p) => p.text), [
  'Meenakshi Mission Hospital', 'Meena Ramesh', 'Dr. M. Sampathkumar', 'Cardiology', '2026-12-03', '09:00', 'WA00T1',
]);
assert.match(tools.instructions(), /WhatsApp message was sent/);
assert.doesNotMatch(tools.instructions(), /Say an SMS was sent/);
console.log('OK IVR booking confirmation goes out as a WhatsApp template; the assistant says WhatsApp');

/* 5. Webhook security */
assert.equal(whatsapp.verifySubscription('subscribe', 'anything', 'c1'), null, 'no verify token configured: refused');
process.env.WHATSAPP_VERIFY_TOKEN = 'my-verify-token';
assert.equal(whatsapp.verifySubscription('subscribe', 'my-verify-token', 'c1'), 'c1');
assert.equal(whatsapp.verifySubscription('subscribe', 'wrong', 'c1'), null);
const raw = Buffer.from(JSON.stringify({ entry: [] }));
assert.equal(whatsapp.isSignedByMeta(raw, 'sha256=abc'), false, 'no app secret configured: refused');
process.env.WHATSAPP_APP_SECRET = 'app-secret';
const good = 'sha256=' + createHmac('sha256', 'app-secret').update(raw).digest('hex');
assert.equal(whatsapp.isSignedByMeta(raw, good), true);
assert.equal(whatsapp.isSignedByMeta(Buffer.from(raw.toString() + ' '), good), false, 'body changed');
assert.equal(whatsapp.isSignedByMeta(raw, undefined), false);
console.log('OK WhatsApp webhook: verify token handshake, Meta signature required');

delete process.env.MESSAGING_CHANNEL;
delete process.env.SMS_REQUIRE_DLT;
assert.equal(messaging.channel, 'sms', 'switching back to SMS later is one setting');
console.log('\nAll WhatsApp checks passed.');
