/**
 * The caller's mobile number must be right before it is used for a booking,
 * a bank look-up or any hospital record: every format and spoken form is
 * understood, wrong lengths and impossible numbers are refused, and a number
 * the caller SAID is read back and confirmed (in a later caller turn) first.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeAudit } from './helpers/fakes.mjs';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const DIST = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const load = (path) => require(`${DIST}/${path}`);

process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-1234567890';
const { normalizeMobile, spokenToDigits, readBackDigits } = load('common/phone.js');
const { HospitalToolsService } = load('modules/hospital/hospital-tools.service.js');
const { BankingToolsService } = load('modules/banking/banking-tools.service.js');
const { MockCbsAdapter } = load('modules/banking/cbs/mock-cbs.adapter.js');
const { PhoneOtpService } = load('modules/verification/phone-otp.service.js');

/* 1. Formats and spoken numbers */
const ok = (input) => normalizeMobile(input);
for (const input of [
  '9123456780', '91234 56780', '+91 91234-56780', '09123456780', '919123456780', '(+91) 912 345 6780',
  'nine one two three four five six seven eight zero',
  'nine one two three four, five six seven eight oh',
  'onbadhu onnu rendu moonu naalu anju aaru ezhu ettu poojyam',
  'ஒன்பது ஒன்று இரண்டு மூன்று நான்கு ஐந்து ஆறு ஏழு எட்டு பூஜ்ஜியம்',
  '௯௧௨௩௪௫௬௭௮௦',
  '91234 five six seven eight zero',
]) {
  const result = ok(input);
  assert.equal(result.ok, true, `${input}: ${result.reason}`);
  assert.equal(result.e164, '+919123456780', input);
}
assert.equal(spokenToDigits('double nine eight seven triple six five four'), '998766654', 'double / triple');
assert.equal(ok('nine double eight seven six five four three two one').e164, '+919887654321');
assert.equal(ok('912345678').ok, false, '9 digits');
assert.match(ok('912345678').reason, /heard 9/);
assert.equal(ok('91234567801').ok, false, '11 digits that are not 0 + number');
assert.match(ok('1234567890').reason, /start with 6, 7, 8 or 9/);
assert.equal(ok('nine one two').ok, false, 'too few spoken digits');
assert.equal(ok('').ok, false);
assert.equal(ok('+44 7700 900123').e164, '+447700900123', 'foreign caller ID kept');
assert.equal(readBackDigits('+919123456780'), '9 1 2 3 4, 5 6 7 8 0');
console.log('OK formats: digits, +91/0 prefixes, spoken English and Tamil, double/triple; wrong numbers refused');

/* 2. Hospital: a spoken number is confirmed before anything is looked up or booked */
const lookups = [];
const hms = {
  findPatientsByPhone: async (phone) => (lookups.push(phone), [{ patientId: 'p1', patientCode: 'PAT-1', fullName: 'Meena Ramesh', phoneNumber: phone, dateOfBirth: null }]),
  findPatientByPhone: async () => null,
  listDoctors: async () => [],
  listUpcomingAppointmentsForPatient: async () => [],
};
const tools = new HospitalToolsService({}, { isConfigured: false }, {}, fakeAudit(), hms);
tools.startSession('h', { organizationName: 'City Hospital' });
tools.noteCallerTurn('h'); // caller: "9123456781" (misheard)
const first = await tools.execute('h', 'verify_patient', { phone_number: '9123456781' });
assert.equal(first.needs_number_confirmation, true);
assert.equal(first.read_back.mobile, '9 1 2 3 4, 5 6 7 8 1');
assert.equal(lookups.length, 0, 'nothing looked up before the caller confirmed');
const sameTurn = await tools.execute('h', 'verify_patient', { phone_number: '9123456781' });
assert.equal(sameTurn.needs_number_confirmation, true, 'repeating in the same turn is not a yes');
tools.noteCallerTurn('h'); // caller: "No, the last digit is zero"
const corrected = await tools.execute('h', 'verify_patient', { phone_number: '9123456780' });
assert.equal(corrected.needs_number_confirmation, true, 'a corrected number is read back again');
assert.equal(corrected.read_back.mobile, '9 1 2 3 4, 5 6 7 8 0');
tools.noteCallerTurn('h'); // caller: "Yes"
const confirmed = await tools.execute('h', 'verify_patient', { phone_number: '9123456780' });
assert.equal(confirmed.can_book, true);
assert.deepEqual(lookups, ['+919123456780'], 'only the confirmed number was ever used');
tools.noteCallerTurn('h');
assert.notEqual((await tools.execute('h', 'verify_patient', { phone_number: '9123456780', full_name: 'Meena Ramesh' })).needs_number_confirmation, true, 'confirmed once per call');
assert.notEqual((await tools.execute('h', 'register_patient', { full_name: 'Devi Ramesh', phone_number: '9123456780' })).needs_number_confirmation, true);

// Phone call: the caller ID, or the same number said aloud, needs no read back.
const phoneCall = new HospitalToolsService({}, { isConfigured: false }, {}, fakeAudit(), hms);
phoneCall.startSession('p', { organizationName: 'City Hospital', callerPhone: '+919876543210' });
phoneCall.noteCallerTurn('p');
assert.notEqual((await phoneCall.execute('p', 'verify_patient', {})).needs_number_confirmation, true, 'caller ID');
assert.notEqual((await phoneCall.execute('p', 'verify_patient', { phone_number: '98765 43210' })).needs_number_confirmation, true, 'same as caller ID');
assert.equal((await phoneCall.execute('p', 'verify_patient', { phone_number: '9123456780' })).needs_number_confirmation, true, 'another number is confirmed');
// Registration with an unconfirmed spoken number is held too.
const reg = new HospitalToolsService({}, { isConfigured: false }, {}, fakeAudit(), hms);
reg.startSession('r', { organizationName: 'City Hospital' });
reg.noteCallerTurn('r');
assert.equal((await reg.execute('r', 'register_patient', { full_name: 'New Person', phone_number: '9000000001' })).needs_number_confirmation, true);
assert.match(tools.instructions(), /needs_number_confirmation/);
console.log('OK hospital: spoken numbers read back and confirmed before any look-up, booking or registration');

/* 3. Banking: the same rule before a customer is looked up */
const bank = new BankingToolsService(new MockCbsAdapter(null), fakeAudit());
bank.startSession('b', { organizationName: 'Demo Bank' });
bank.noteCallerTurn('b');
const bankFirst = await bank.execute('b', 'verify_customer', { phone_number: '9123456780', card_last4: '5566' });
assert.equal(bankFirst.needs_number_confirmation, true);
assert.equal(bankFirst.verified, undefined, 'not verified on an unconfirmed number');
bank.noteCallerTurn('b'); // "Yes"
const bankOk = await bank.execute('b', 'verify_customer', { phone_number: '9123456780', card_last4: '5566' });
assert.equal(bankOk.verified, true);
const bankPhone = new BankingToolsService(new MockCbsAdapter(null), fakeAudit());
bankPhone.startSession('bp', { organizationName: 'Demo Bank', callerPhone: '+919123456780' });
bankPhone.noteCallerTurn('bp');
assert.equal((await bankPhone.execute('bp', 'verify_customer', { card_last4: '5566' })).verified, true, 'caller ID needs no read back');
assert.match(bank.instructions(), /needs_number_confirmation/);
console.log('OK banking: spoken numbers confirmed before the customer is looked up; caller ID trusted');

/* 4. One-time code to the number before anything is booked, cancelled or looked up */
delete process.env.PHONE_OTP;
delete process.env.NODE_ENV;
const noProvider = { isConfigured: false, channelLabel: 'SMS', send: async () => ({ status: 'skipped', reason: 'not configured' }) };
const otp = new PhoneOtpService(noProvider);
assert.equal(otp.mode, 'dev', 'no provider, not production: test mode');
const shown = [];
otp.onDevCode((event) => shown.push(event));
const lookups2 = [];
const hms2 = { ...hms, findPatientsByPhone: async (phone) => (lookups2.push(phone), hms.findPatientsByPhone(phone)) };
const h2 = new HospitalToolsService({}, noProvider, {}, fakeAudit(), hms2, undefined, undefined, undefined, otp);
h2.startSession('o', { organizationName: 'City Hospital', conversationId: 'conv-o' });
h2.noteCallerTurn('o'); // "9123456780"
assert.equal((await h2.execute('o', 'verify_patient', { phone_number: '9123456780' })).needs_number_confirmation, true);
h2.noteCallerTurn('o'); // "yes"
const sent = await h2.execute('o', 'verify_patient', { phone_number: '9123456780' });
assert.equal(sent.needs_otp, true);
assert.equal(sent.otp_sent, true);
assert.equal(sent.mobile_last_digits, '6780');
assert.ok(!JSON.stringify(sent).includes(shown[0].code), 'the code never goes to the assistant');
assert.equal(shown.length, 1);
assert.equal(shown[0].conversationId, 'conv-o', 'shown only to this call');
assert.match(shown[0].mobile, /\*/, 'number masked');
assert.equal(lookups2.length, 0, 'nothing looked up before the code');
h2.noteCallerTurn('o');
const again = await h2.execute('o', 'verify_patient', { phone_number: '9123456780' });
assert.equal(again.otp_sent, true);
assert.equal(shown.length, 1, 'no second code without resend');
const wrong = shown[0].code === '000000' ? '111111' : '000000';
const bad = await h2.execute('o', 'verify_patient', { phone_number: '9123456780', otp_code: wrong });
assert.equal(bad.otp_wrong, true);
assert.equal(bad.attempts_left, 2);
const good = await h2.execute('o', 'verify_patient', { phone_number: '9123456780', otp_code: shown[0].code.split('').join(' ') });
assert.equal(good.can_book, true, 'right code (even spoken with spaces): identified');
assert.deepEqual(lookups2, ['+919123456780']);
assert.notEqual((await h2.execute('o', 'verify_patient', { phone_number: '9123456780', full_name: 'Meena Ramesh' })).needs_otp, true, 'once per number per call');
assert.notEqual((await h2.execute('o', 'register_patient', { full_name: 'Devi Ramesh', phone_number: '9123456780' })).needs_otp, true);
// Before the code: no booking, no cancel (the tools need a verified caller).
const h3 = new HospitalToolsService({}, noProvider, {}, fakeAudit(), hms2, undefined, undefined, undefined, otp);
h3.startSession('o3', { organizationName: 'City Hospital' });
assert.notEqual((await h3.execute('o3', 'book_appointment', { doctor_id: 'd', date: '2026-12-10', time: '09:00', patient_name: 'Meena' })).booked, true);
assert.equal((await h3.execute('o3', 'cancel_appointment', { reference: 'ABC123' })).ok, false);
// Three wrong codes end that code.
const h4 = new HospitalToolsService({}, noProvider, {}, fakeAudit(), hms2, undefined, undefined, undefined, otp);
h4.startSession('o4', { organizationName: 'City Hospital', callerPhone: '+919000000004' });
await h4.execute('o4', 'verify_patient', {});
for (let i = 0; i < 2; i++) await h4.execute('o4', 'verify_patient', { otp_code: '999999' === shown.at(-1).code ? '888888' : '999999' });
const locked = await h4.execute('o4', 'verify_patient', { otp_code: '999999' === shown.at(-1).code ? '888888' : '999999' });
assert.equal(locked.attempts_left, 0);
assert.equal((await h4.execute('o4', 'verify_patient', { otp_code: shown.at(-1).code })).otp_expired, true, 'a used-up code no longer works');
// Flooding a number is refused.
const flood = new PhoneOtpService(noProvider);
const st = {};
assert.equal((await flood.require(st, '+919000000009')).otp_sent, true);
assert.equal((await flood.require(st, '+919000000009', { resend: true })).otp_rate_limited, true, 'one code per 30 seconds');
console.log('OK OTP: read back, then a code; wrong / reused codes refused; no flooding; code never reaches the assistant');

// Banking: the code comes before the customer is looked up. (Own service: the hospital part just used this number's cooldown.)
const bankOtp = new PhoneOtpService(noProvider);
const bankShown = [];
bankOtp.onDevCode((event) => bankShown.push(event));
const b2 = new BankingToolsService(new MockCbsAdapter(null), fakeAudit(), undefined, bankOtp);
b2.startSession('bo', { organizationName: 'Demo Bank', callerPhone: '+919123456780', conversationId: 'conv-b' });
b2.noteCallerTurn('bo');
const bankCode = await b2.execute('bo', 'verify_customer', { card_last4: '5566' });
assert.equal(bankCode.needs_otp, true, 'even from the caller ID, a code is sent (PHONE_OTP_TRUST_CALLER_ID off)');
assert.equal(bankCode.verified, undefined);
const bankDone = await b2.execute('bo', 'verify_customer', { card_last4: '5566', otp_code: bankShown.at(-1).code });
assert.equal(bankDone.verified, true);
assert.ok((await b2.execute('bo', 'get_account_balance', {})).ok !== false, 'balance after code + card digits');
process.env.PHONE_OTP_TRUST_CALLER_ID = 'true';
const b3 = new BankingToolsService(new MockCbsAdapter(null), fakeAudit(), undefined, bankOtp);
b3.startSession('bt', { organizationName: 'Demo Bank', callerPhone: '+919123456780' });
assert.equal((await b3.execute('bt', 'verify_customer', { card_last4: '5566' })).verified, true, 'option: trust the caller ID');
delete process.env.PHONE_OTP_TRUST_CALLER_ID;
console.log('OK banking OTP: code before the customer is looked up; caller ID trusted only when configured');

// Production without a provider: nothing can be verified (fail closed); PHONE_OTP=off turns codes off.
process.env.NODE_ENV = 'production';
assert.equal(otp.mode, 'unavailable');
const prod = new HospitalToolsService({}, noProvider, {}, fakeAudit(), hms2, undefined, undefined, undefined, otp);
prod.startSession('pr', { organizationName: 'City Hospital', callerPhone: '+919123456780' });
assert.equal((await prod.execute('pr', 'verify_patient', {})).otp_unavailable, true);
delete process.env.NODE_ENV;
process.env.PHONE_OTP = 'off';
assert.equal(otp.mode, 'off');
delete process.env.PHONE_OTP;
const provider = { isConfigured: true, channelLabel: 'WhatsApp', sent: [], send: async (to, body, opts) => (provider.sent.push({ to, opts }), { status: 'sent', sid: 'x' }) };
const real = new PhoneOtpService(provider);
assert.equal(real.mode, 'send');
const st2 = {};
assert.match((await real.require(st2, '+919123456780')).message, /WhatsApp/);
assert.equal(provider.sent[0].to, '+919123456780');
assert.equal(provider.sent[0].opts.templateKey, 'phone_otp');
assert.match(provider.sent[0].opts.vars.code, /^\d{6}$/);
console.log('OK OTP delivery: SMS/WhatsApp when configured, test mode in development, refused in production without a provider');

console.log('\nAll phone number checks passed.');
