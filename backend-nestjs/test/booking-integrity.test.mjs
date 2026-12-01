/**
 * Booking integrity: phone numbers stored in one validated format, one
 * active booking per person, confirmation SMS with the reference sent once,
 * no duplicate doctors.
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

process.env.SMS_DEFAULT_COUNTRY_CODE = '+91';
const { normalizeMobile, phoneLast10, doctorNameKey, sameDoctorName } = load('common/phone.js');
const { HospitalToolsService } = load('modules/hospital/hospital-tools.service.js');
const { RemindersService } = load('modules/hospital/reminders.service.js');
const { DoctorImportService } = load('modules/hospital/doctor-import.service.js');
const { findBookingConflict } = load('modules/hospital/booking-rules.js');

/* 0. Duplicate-booking rule (business rule table in booking-rules.ts) */
{
  const held = [{ id: 'A', doctorId: 'DR-RAVI', date: '2026-12-05', time: '10:00' }];
  const check = (doctorId, date, time) => findBookingConflict(held, { doctorId, date, time }, (row) => row);
  assert.equal(check('DR-RAVI', '2026-12-12', '10:00'), null, 'same doctor, different date = follow-up visit, allowed');
  assert.equal(check('dr-ravi', '2026-12-05', '10:00')?.sameDoctor, true, 'same doctor, same date and time = duplicate');
  assert.equal(check('DR-RAVI', '2026-12-05', '16:30')?.sameDoctor, true, 'same doctor twice on one day = duplicate');
  assert.equal(check('DR-MEENA', '2026-12-05', '10:00:00')?.sameDoctor, false, 'other doctor at the same date and time = clash');
  assert.equal(check('DR-MEENA', '2026-12-05', '11:00'), null, 'other doctor, same day, other time = allowed');
  console.log('OK duplicate rule: follow-ups allowed; same doctor same day and same time refused');
}

/* 1. Phone numbers */
for (const input of ['9876543210', '+91 98765 43210', '+919876543210', '098765 43210', '91-98765-43210', '(987) 654-3210']) {
  const result = normalizeMobile(input);
  assert.equal(result.ok, true, input);
  assert.equal(result.e164, '+919876543210', input);
}
assert.equal(normalizeMobile('1838756536').ok, false, 'Indian mobiles start with 6-9 (a misheard first digit is caught)');
assert.equal(normalizeMobile('98713 24876 55 47').ok, false, 'too many digits');
assert.equal(normalizeMobile('98765').ok, false);
assert.equal(normalizeMobile('').ok, false);
assert.deepEqual(normalizeMobile('+447700900123'), { ok: true, e164: '+447700900123', last10: '7700900123' }, 'foreign caller ID kept as E.164');
assert.equal(phoneLast10('+91 98765-43210'), '9876543210');
console.log('OK phone numbers: one format (+91XXXXXXXXXX), invalid numbers refused');

/* 2. Doctor names */
assert.equal(sameDoctorName('Dr. Paul Vincent', 'Dr. D. Paul Vincent'), 'compatible');
assert.equal(sameDoctorName('Dr. Anand K. S.', 'Dr. K.S. Anand'), 'same');
assert.equal(sameDoctorName('Dr Ravi Kumar', 'Dr. Ravi  Kumar'), 'same');
assert.equal(sameDoctorName('Dr. M. Karthikeyan', 'Dr. S. Karthikeyan'), 'different', 'different initials = different people');
assert.equal(sameDoctorName('Dr. Senthilkumar K. M', 'Dr. K. Senthil Kumar'), 'different');
assert.deepEqual(doctorNameKey('Dr. T. Kasi Viswanathan'), { words: 'kasi viswanathan', initials: 't' });
console.log('OK doctor names compared without titles, dots or initial order');

/* 3. Voice tools: validated numbers, saved in one format */
const created = [];
const hms = {
  findPatientByPhone: async () => null,
  createPatient: async (input) => (created.push(input), { patientId: 'p-new', patientCode: 'PAT-1', fullName: input.fullName, phoneNumber: input.phoneNumber, dateOfBirth: null }),
  listUpcomingAppointmentsForPatient: async () => [],
};
const sms = { isConfigured: true, send: async () => ({ status: 'sent', sid: 'SM1' }), toE164: (v) => v };
const tools = new HospitalToolsService({}, sms, {}, fakeAudit(), hms);
tools.startSession('web', { conversationId: 'c1', organizationName: 'City Hospital' });
let result = await tools.execute('web', 'register_patient', { full_name: 'Madhu Priya', phone_number: '1838756536' });
assert.equal(result.invalid_phone, true, 'misheard number refused');
assert.match(result.error, /digit by digit/);
assert.equal(created.length, 0, 'nothing saved');
result = await tools.execute('web', 'register_patient', { full_name: 'Madhu Priya', phone_number: '88387 56536' });
assert.equal(result.registered, true);
assert.equal(created[0].phoneNumber, '+918838756536', 'stored as +91XXXXXXXXXX');
assert.equal(result.mobile_last_digits, '6536', 'assistant can confirm the saved number');
tools.startSession('web2', { conversationId: 'c2', organizationName: 'City Hospital' });
assert.equal((await tools.execute('web2', 'verify_patient', { phone_number: '12345', full_name: 'X' })).invalid_phone, true);
assert.match(tools.instructions(), /read it back digit by digit/);
console.log('OK IVR registration validates and normalises the mobile number');

/* 4. Already booked → not booked again; booking → SMS with reference, once */
const log = fakeRepo('notificationId');
const smsCalls = [];
const smsTracked = { toE164: (v) => (String(v).startsWith('+') ? v : `+91${v}`), dltTemplateId: () => null, send: async (to, body) => (smsCalls.push({ to, body }), { status: 'sent', sid: `SM${smsCalls.length}`, to }) };
const notifier = new RemindersService(log, {}, smsTracked, fakeAudit());
const booked = [];
const hms2 = {
  findPatientByPhone: async () => ({ patientId: 'p1', patientCode: 'PAT-1', fullName: 'Lakshmi Devi', phoneNumber: '+919876543211', dateOfBirth: '1990-05-14' }),
  listUpcomingAppointmentsForPatient: async () => booked,
  listDoctors: async () => [{ doctorId: 'd1', doctorName: 'Dr. Ravi Kumar', departmentId: 'dep1', departmentName: 'Cardiology', specialization: 'Heart' }],
  findConflictingAppointment: async (_p, doctorId, date, time, excludeId) => {
    const hit = findBookingConflict(
      booked.filter((row) => row.appointmentId !== excludeId),
      { doctorId, date, time },
      (row) => ({ doctorId: row.doctorId, date: row.appointmentDate, time: row.appointmentTime }),
    );
    return hit ? { ...hit.row, sameDoctor: hit.sameDoctor } : null;
  },
  createAppointment: async (input) => {
    const n = booked.length + 1;
    const row = { appointmentId: `a${n}`, appointmentCode: n === 1 ? 'APT-20261201-AB12CD' : `APT-20261201-ZZ00${n}${n}`, doctorId: input.doctorId, doctorName: 'Dr. Ravi Kumar', departmentName: 'Cardiology', appointmentDate: input.appointmentDate, appointmentTime: input.appointmentTime };
    booked.push(row);
    return row;
  },
};
const bookingTools = new HospitalToolsService({}, smsTracked, {}, fakeAudit(), hms2, undefined, undefined, notifier);
bookingTools.startSession('call', { callerPhone: '+919876543211', conversationId: 'conv-1', organizationName: 'City Hospital' });
await bookingTools.execute('call', 'verify_patient', { full_name: 'Lakshmi' });
const first = await bookingTools.execute('call', 'book_appointment', { doctor_id: 'd1', date: '2026-12-01', time: '10:30' });
assert.equal(first.booked, true);
assert.equal(first.reference, 'AB12CD');
assert.equal(first.sms_sent, true);
assert.equal(smsCalls.length, 1);
assert.equal(smsCalls[0].to, '+919876543211', 'SMS to the patient mobile');
assert.match(smsCalls[0].body, /Ref AB12CD/, 'SMS carries the reference');
assert.match(smsCalls[0].body, /Dr\. Ravi Kumar \(Cardiology\) on 2026-12-01 at 10:30/);
const logged = log.all().find((row) => row.dedupeKey === 'booking_confirmation:a1');
assert.equal(logged.status, 'sent', 'confirmation tracked with its delivery status');

// Same person, same doctor, same date (new call): refused, told it is already booked.
bookingTools.startSession('call2', { callerPhone: '+919876543211', conversationId: 'conv-2', organizationName: 'City Hospital' });
await bookingTools.execute('call2', 'verify_patient', { full_name: 'Lakshmi' });
const second = await bookingTools.execute('call2', 'book_appointment', { doctor_id: 'd1', date: '2026-12-01', time: '10:30' });
assert.equal(second.ok, false);
assert.equal(second.already_booked, true, 'already booked');
assert.equal(booked.length, 1, 'no second booking created');
assert.match(second.message, /already has an appointment with this doctor on this date/);
const sameDayOtherTime = await bookingTools.execute('call2', 'book_appointment', { doctor_id: 'd1', date: '2026-12-01', time: '16:00' });
assert.equal(sameDayOtherTime.already_booked, true, 'same doctor twice on one day is a duplicate');
assert.equal(booked.length, 1);

// Same person, same doctor, a different date: a follow-up visit, booked.
const followUp = await bookingTools.execute('call2', 'book_appointment', { doctor_id: 'd1', date: '2026-12-08', time: '10:30' });
assert.equal(followUp.booked, true, 'follow-up on another date is allowed');
assert.equal(booked.length, 2);

// Moving the follow-up onto the day that already has this doctor: refused, nothing moved.
let moved = 0;
hms2.findPatientAppointmentByReference = async (_p, ref) => booked.find((row) => row.appointmentCode.endsWith(ref)) ?? null;
hms2.rescheduleAppointment = async () => { moved += 1; return booked[1]; };
const badMove = await bookingTools.execute('call2', 'reschedule_appointment', { reference: 'ZZ0022', date: '2026-12-01', time: '12:00' });
assert.equal(badMove.ok, false);
assert.equal(badMove.already_booked, true, 'reschedule cannot create a duplicate');
assert.equal(moved, 0);
const goodMove = await bookingTools.execute('call2', 'reschedule_appointment', { reference: 'ZZ0022', date: '2026-12-08', time: '11:30' });
assert.equal(goodMove.rescheduled, true, 'moving within its own day does not clash with itself');
assert.equal(moved, 1);

// The confirmation itself is never re-sent for the same appointment.
assert.equal(await notifier.sendTracked({ type: 'appointment_details', dedupeKey: 'booking_confirmation:a1', to: '+919876543211', body: 'x' }), 'already_sent');
console.log('OK duplicate refused, follow-up booked, reschedule checked; booking SMS with reference sent once and tracked');

/* 4b. New booking needs only the registered mobile; existing records need full verification */
{
  const texts = [];
  const made = [];
  const hms = {
    // As in the live data: registered, no date of birth on file.
    findPatientByPhone: async () => ({ patientId: 'p9', patientCode: 'PAT-9', fullName: 'Madhu Priya', phoneNumber: '+918838756536', dateOfBirth: null }),
    listUpcomingAppointmentsForPatient: async () => made,
    listDoctors: async () => [{ doctorId: 'dS', doctorName: 'Dr. M. Sampathkumar', departmentId: 'card', departmentName: 'Cardiology' }],
    findConflictingAppointment: async (_p, doctorId, date, time) => {
      const hit = findBookingConflict(made, { doctorId, date, time }, (row) => ({ doctorId: row.doctorId, date: row.appointmentDate, time: row.appointmentTime }));
      return hit ? { ...hit.row, sameDoctor: hit.sameDoctor } : null;
    },
    createAppointment: async (input) => {
      const row = { appointmentId: `n${made.length + 1}`, appointmentCode: `APT-20261202-QQ00${made.length + 1}0`, doctorId: input.doctorId, doctorName: 'Dr. M. Sampathkumar', departmentName: 'Cardiology', appointmentDate: input.appointmentDate, appointmentTime: input.appointmentTime };
      made.push(row);
      return row;
    },
  };
  const sms = { isConfigured: true, send: async (to, body) => (texts.push({ to, body }), { status: 'sent', sid: 'SMx', to }) };
  const t = new HospitalToolsService({}, sms, {}, fakeAudit(), hms);

  // Nothing identified yet: booking is refused and the assistant is told to ask for the mobile.
  t.startSession('b0', { conversationId: 'k0', organizationName: 'City Hospital' });
  const none = await t.execute('b0', 'book_appointment', { doctor_id: 'dS', date: '2026-12-02', time: '09:00' });
  assert.equal(none.needs_verification, true);
  assert.match(none.error, /registered mobile number/);

  // The transcript case: mobile + a date of birth, but none is on file.
  t.startSession('b1', { conversationId: 'k1', organizationName: 'City Hospital' });
  const byDob = await t.execute('b1', 'verify_patient', { phone_number: '8838756536', date_of_birth: '1998-07-30' });
  assert.equal(byDob.can_book, true, 'registered mobile is enough to book');
  assert.equal(byDob.verified, false);
  assert.equal(byDob.need_full_name, true, 'asked for the name instead of failing');
  assert.equal(byDob.attempts_left, undefined, 'missing DOB on file is not a failed attempt');
  assert.equal(byDob.patient_name, undefined, 'name not revealed to an unverified caller');
  const booked = await t.execute('b1', 'book_appointment', { doctor_id: 'dS', date: '2026-12-02', time: '09:00' });
  assert.equal(booked.booked, true, 'first-time booking goes through');
  assert.equal(texts.at(-1).to, '+918838756536', 'confirmation goes to the registered mobile');
  // ...but existing records stay closed until verified.
  assert.equal((await t.execute('b1', 'list_my_appointments', {})).needs_verification, true);
  assert.equal((await t.execute('b1', 'cancel_appointment', { reference: 'QQ0010' })).needs_verification, true);

  // Only the mobile, no name/DOB: identified, can book.
  t.startSession('b2', { conversationId: 'k2', organizationName: 'City Hospital' });
  const byPhone = await t.execute('b2', 'verify_patient', { phone_number: '8838756536' });
  assert.equal(byPhone.ok, true);
  assert.equal(byPhone.can_book, true);
  // Same doctor, same day again: refused, but the unverified caller is not told the details.
  const dup = await t.execute('b2', 'book_appointment', { doctor_id: 'dS', date: '2026-12-02', time: '10:00' });
  assert.equal(dup.already_booked, true);
  assert.equal(dup.existing, undefined, 'no booking details for an unverified caller');
  assert.equal(dup.sms_sent, true, 'details texted to the registered mobile instead');
  assert.equal(made.length, 1);
  // A follow-up on another date is fine.
  assert.equal((await t.execute('b2', 'book_appointment', { doctor_id: 'dS', date: '2026-12-09', time: '09:00' })).booked, true);

  // Wrong name: counted as a failed attempt, records stay closed, a new booking is still allowed.
  t.startSession('b3', { conversationId: 'k3', organizationName: 'City Hospital' });
  const wrong = await t.execute('b3', 'verify_patient', { phone_number: '8838756536', full_name: 'Someone Else' });
  assert.equal(wrong.verified, false);
  assert.equal(wrong.attempts_left, 2);
  assert.equal(wrong.can_book, true);
  assert.equal((await t.execute('b3', 'list_my_appointments', {})).needs_verification, true);

  // Right name: fully verified, existing bookings read back.
  const right = await t.execute('b3', 'verify_patient', { phone_number: '8838756536', full_name: 'Madhu Priya' });
  assert.equal(right.verified, true);
  assert.equal(right.upcoming_appointments.length, 2);
  const dupVerified = await t.execute('b3', 'book_appointment', { doctor_id: 'dS', date: '2026-12-02', time: '11:00' });
  assert.equal(dupVerified.existing.reference, 'QQ0010', 'verified caller hears the existing booking');

  assert.match(t.instructions(), /never refuse a new booking because a name or date of birth did not match/);
  console.log('OK new booking needs only the registered mobile; existing records need name or date of birth');
}

/* 5. Doctor import never creates a second entry for a known doctor */
const domains = fakeRepo('domainId');
const departments = fakeRepo('departmentId');
const doctors = fakeRepo('doctorId');
await domains.save({ domainId: 'dom', domainCode: 'hospital' });
await departments.save({ departmentId: 'uro', domainId: 'dom', departmentCode: 'urology', departmentName: 'Urology', isActive: true });
await departments.save({ departmentId: 'ana', domainId: 'dom', departmentCode: 'anesthesiology', departmentName: 'Anesthesiology', isActive: true });
await doctors.save({ doctorId: 'doc1', domainId: 'dom', departmentId: 'uro', doctorName: 'Dr. Paul Vincent', specialization: 'Urology', isActive: true });
await doctors.save({ doctorId: 'doc2', domainId: 'dom', departmentId: 'ana', doctorName: 'Dr. Anand K. S.', specialization: 'Anaesthesia', isActive: true });
const importer = new DoctorImportService({ listAvailableDoctors: async () => [] }, domains, departments, doctors);
const outcome = await importer.apply({
  doctors: [
    { name: 'Dr. D. Paul Vincent', department: 'Urology', specialization: 'Urology' },
    { name: 'Dr. K.S. Anand', department: 'Anesthesiology', specialization: 'Anaesthesiology' },
    { name: 'Dr. Anand K S', department: 'Anesthesiology', specialization: 'Anaesthesiology' },
    { name: 'Dr. Karthikeyan', department: 'Psychiatry', specialization: 'Psychiatry' },
  ],
});
assert.equal(outcome.doctorsUpdated, 2, 'known doctors updated, not duplicated');
assert.equal(outcome.doctorsCreated, 1, 'only the new doctor is created');
assert.equal(doctors.all().filter((doctor) => /Vincent/.test(doctor.doctorName)).length, 1);
assert.equal(doctors.all().filter((doctor) => /Anand/.test(doctor.doctorName)).length, 1);
console.log('OK doctor import: no duplicate entries for the same doctor');

console.log('\nAll booking integrity checks passed.');
