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

/* 4c. Family members on one mobile */
{
  const { isNamedPatient, samePersonName, pickPatientByName } = load('modules/hospital/patient-names.js');
  assert.equal(isNamedPatient('Lakshmi', 'Lakshmi Ramesh'), true);
  assert.equal(isNamedPatient('Lakshmi Ramesh', 'Karthik Ramesh'), false, 'a shared family word is not the same person');
  assert.equal(isNamedPatient('Meena Ramesh', 'Karthik Ramesh'), false);
  assert.equal(isNamedPatient('Lakshmy Ramesh', 'Lakshmi Ramesh'), true, 'one-letter transcription slip');
  assert.equal(isNamedPatient('Sampathkumar', 'M. Sampath Kumar'), true, 'run-together words, initials ignored');
  assert.equal(isNamedPatient('Lakshmi Ramesh Kumar', 'Lakshmi Ramesh'), true, 'caller adds a word');
  assert.equal(samePersonName('Madhu', 'Madhu Priya'), true);
  assert.equal(samePersonName('Meena Ramesh', 'Karthik Ramesh'), false);
  const family = [{ fullName: 'Karthik Ramesh' }, { fullName: 'Lakshmi Ramesh' }];
  assert.equal(pickPatientByName(family, 'Ramesh').ambiguous, true, 'shared word only: ask the full name');
  assert.equal(pickPatientByName(family, 'lakshmi').match.fullName, 'Lakshmi Ramesh');
  assert.deepEqual(pickPatientByName(family, 'Meena'), {}, 'not on this number');

  // Call flow: the son's number; he books for his mother, who is not registered yet.
  const people = [{ patientId: 'son', patientCode: 'PAT-S', fullName: 'Karthik Ramesh', phoneNumber: '+919876500001', dateOfBirth: null }];
  const appts = [];
  const texts = [];
  let createdPatients = 0;
  const hms = {
    findPatientByPhone: async () => people.at(-1),
    findPatientsByPhone: async () => [...people],
    createPatient: async (input) => {
      createdPatients += 1;
      const row = { patientId: `p${createdPatients}`, patientCode: `PAT-${createdPatients}`, fullName: input.fullName, phoneNumber: input.phoneNumber, dateOfBirth: null };
      people.push(row);
      return row;
    },
    listUpcomingAppointmentsForPatient: async (id) => appts.filter((row) => row.patientId === id),
    listDoctors: async () => [{ doctorId: 'dS', doctorName: 'Dr. M. Sampathkumar', departmentId: 'card', departmentName: 'Cardiology' }],
    // Per person: the mother and the son are different patients.
    findConflictingAppointment: async (patientId, doctorId, date, time) => {
      const mine = appts.filter((row) => row.patientId === patientId);
      const hit = findBookingConflict(mine, { doctorId, date, time }, (row) => ({ doctorId: row.doctorId, date: row.appointmentDate, time: row.appointmentTime }));
      return hit ? { ...hit.row, sameDoctor: hit.sameDoctor } : null;
    },
    createAppointment: async (input) => {
      const row = { ...input, appointmentId: `x${appts.length + 1}`, appointmentCode: `APT-20261203-FM00${appts.length + 1}0`, doctorName: 'Dr. M. Sampathkumar', departmentName: 'Cardiology' };
      appts.push(row);
      return row;
    },
  };
  const sms = { isConfigured: true, send: async (to, body) => (texts.push({ to, body }), { status: 'sent', sid: 'SMf', to }) };
  const t = new HospitalToolsService({}, sms, {}, fakeAudit(), hms);
  t.startSession('fam', { conversationId: 'f1', organizationName: 'City Hospital' });
  assert.equal((await t.execute('fam', 'verify_patient', { phone_number: '9876500001' })).can_book, true);

  const notYet = await t.execute('fam', 'book_appointment', { doctor_id: 'dS', date: '2026-12-03', time: '09:00', patient_name: 'Meena Ramesh' });
  assert.equal(notYet.patient_not_on_number, true, 'mother is not booked under the son');
  assert.equal(appts.length, 0);

  const reg = await t.execute('fam', 'register_patient', { full_name: 'Meena Ramesh', phone_number: '9876500001' });
  assert.equal(reg.registered, true);
  assert.equal(reg.family_member, true);
  assert.equal(people.find((p) => p.patientId === 'son').fullName, 'Karthik Ramesh', 'son keeps his own record');

  const mum = await t.execute('fam', 'book_appointment', { doctor_id: 'dS', date: '2026-12-03', time: '09:00', patient_name: 'Meena' });
  assert.equal(mum.booked, true);
  assert.equal(appts[0].patientId, 'p1', 'booked for the mother');
  assert.equal(mum.booked_for, 'Meena');
  assert.match(texts.at(-1).body, /appointment confirmed for Meena Ramesh with Dr\. M\. Sampathkumar/);
  assert.equal(texts.at(-1).to, '+919876500001');

  // The son can see the same doctor the same day: different person, not a duplicate.
  const son = await t.execute('fam', 'book_appointment', { doctor_id: 'dS', date: '2026-12-03', time: '10:00', patient_name: 'Karthik' });
  assert.equal(son.booked, true);
  assert.equal(appts[1].patientId, 'son');
  // ...but the mother twice that day is.
  assert.equal((await t.execute('fam', 'book_appointment', { doctor_id: 'dS', date: '2026-12-03', time: '11:00', patient_name: 'Meena Ramesh' })).already_booked, true);

  // Two people on the number and no name: ask whose appointment it is.
  t.startSession('fam2', { conversationId: 'f2', organizationName: 'City Hospital' });
  await t.execute('fam2', 'verify_patient', { phone_number: '9876500001' });
  assert.equal((await t.execute('fam2', 'book_appointment', { doctor_id: 'dS', date: '2026-12-10', time: '09:00' })).need_patient_name, true);
  // Registering someone already on the number does not create a duplicate.
  assert.equal((await t.execute('fam2', 'register_patient', { full_name: 'Karthik Ramesh', phone_number: '9876500001' })).already_registered, true);
  assert.equal(createdPatients, 1);
  // Verifying by name picks the right person; the son hears only his bookings.
  const sonVerified = await t.execute('fam2', 'verify_patient', { phone_number: '9876500001', full_name: 'Karthik Ramesh' });
  assert.equal(sonVerified.verified, true);
  assert.deepEqual(sonVerified.upcoming_appointments.map((row) => row.reference), ['FM0020']);
  assert.match(t.instructions(), /A family can share one mobile number/);

  // Service: registering another name on a mobile creates a patient, never renames.
  const { HospitalService } = load('modules/hospital/hospital.service.js');
  const rows = [{ patientId: 'son', patientCode: 'PAT-S', fullName: 'Karthik Ramesh', phoneNumber: '+919876500001', createdAt: new Date(1) }];
  const repo = {
    createQueryBuilder: () => ({ where() { return this; }, orderBy() { return this; }, getMany: async () => [...rows] }),
    create: (value) => ({ ...value }),
    merge: (target, value) => Object.assign(target, value),
    save: async (value) => (rows.includes(value) ? value : (rows.push({ patientId: `new${rows.length}`, ...value }), rows.at(-1))),
  };
  const service = Object.create(HospitalService.prototype);
  service.patientRepository = repo;
  const mother = await service.createPatient({ fullName: 'Meena Ramesh', phoneNumber: '98765 00001' });
  assert.notEqual(mother.patientId, 'son');
  assert.equal(rows.length, 2, 'new patient on the same mobile');
  assert.equal(rows[0].fullName, 'Karthik Ramesh', 'son not renamed');
  const sameAgain = await service.createPatient({ fullName: 'Karthik Ramesh', phoneNumber: '9876500001' });
  assert.equal(sameAgain.patientId, 'son', 'same person reuses the record');
  assert.equal(rows.length, 2);
  console.log('OK family members share a mobile: booked per person, never renamed, duplicates per person');

  // Confirmation gate (live calls report caller turns): replay of test 5, where the
  // model registered the mother and booked in one breath without a read back.
  const g = new HospitalToolsService({}, sms, {}, fakeAudit(), hms);
  g.startSession('gate', { conversationId: 'g1', organizationName: 'City Hospital' });
  g.noteCallerTurn('gate'); // "9123456780"
  await g.execute('gate', 'verify_patient', { phone_number: '9876500001' });
  g.noteCallerTurn('gate'); // "yes, register her"
  await g.execute('gate', 'register_patient', { full_name: 'Devi Ramesh', phone_number: '9876500001' });
  const before = appts.length;
  const ask = await g.execute('gate', 'book_appointment', { doctor_id: 'dS', date: '2026-12-15', time: '09:00', patient_name: 'Devi' });
  assert.equal(ask.needs_confirmation, true, 'nothing booked without a read back');
  assert.deepEqual(ask.read_back, { patient: 'Devi', doctor: 'Dr. M. Sampathkumar', department: 'Cardiology', date: '2026-12-15', time: '09:00' });
  const again = await g.execute('gate', 'book_appointment', { doctor_id: 'dS', date: '2026-12-15', time: '09:00', patient_name: 'Devi' });
  assert.equal(again.needs_confirmation, true, 'repeating in the same turn is not a yes');
  assert.equal(appts.length, before);
  g.noteCallerTurn('gate'); // "No, make it 10"
  const changed = await g.execute('gate', 'book_appointment', { doctor_id: 'dS', date: '2026-12-15', time: '10:00', patient_name: 'Devi' });
  assert.equal(changed.needs_confirmation, true, 'new details need their own read back');
  g.noteCallerTurn('gate'); // "Yes"
  const done = await g.execute('gate', 'book_appointment', { doctor_id: 'dS', date: '2026-12-15', time: '10:00', patient_name: 'Devi' });
  assert.equal(done.booked, true);
  assert.equal(appts.length, before + 1);
  // Duplicates are refused straight away, without asking the caller to confirm first.
  g.noteCallerTurn('gate');
  assert.equal((await g.execute('gate', 'book_appointment', { doctor_id: 'dS', date: '2026-12-15', time: '11:00', patient_name: 'Devi' })).already_booked, true);
  console.log('OK booking only after the caller heard the details and said yes in a later turn');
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
