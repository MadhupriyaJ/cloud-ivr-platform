import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { RealtimeTool } from '../realtime/azure-realtime';
import { DomainToolkit, normalizeIndustry, ToolCallContext, ToolkitDomain, ToolResult } from '../realtime/domain-toolkit';
import { confirmSpokenNumber, PhoneConfirmationState } from '../realtime/phone-confirmation';
import { OtpSessionState, PhoneOtpService } from '../verification/phone-otp.service';
import { SmsService } from '../notifications/sms.service';
import { PatientEntity } from './patient.entity';
import { HospitalService, toDateOnly, toTimeText, upcomingIstDates } from './hospital.service';
import { AuditService } from '../audit/audit.service';
import { HmsAdapter, HmsError, HmsPatient } from './hms/hms.types';
import { HmsAdapters } from './hms/hms-adapters';
import { AdapterDirectory, asDirectory } from '../integrations/per-domain-adapters';
import { isNamedPatient, pickPatientByName } from './patient-names';
import { DatabaseHmsAdapter } from './hms/database-hms.adapter';
import { idempotencyKey } from './hms/http-hms.adapter';
import { isReady, LabReportAccessService } from './lab-report-access.service';
import { TelemetryService } from '../../common/telemetry';
import { normalizeMobile } from '../../common/phone';
import { RemindersService } from './reminders.service';
import { referenceOf } from './booking-reference';
import { maskPhone } from '../../common/masking';

/**
 * Tools the realtime voice assistant calls to actually do hospital work:
 * find doctors, check slots, verify the caller, book / cancel / reschedule,
 * read lab reports and bills. Everything runs through HospitalService.
 *
 * Identity is enforced here, not left to the model: anything about a patient
 * (appointments, reports, bills) is refused until `verify_patient` or
 * `register_patient` has succeeded in this call.
 */

export type { ToolCallContext } from '../realtime/domain-toolkit';

type SessionPatient = {
  patientId: string;
  patientCode: string;
  fullName: string;
  phoneNumber: string;
  dateOfBirth?: string | Date | null;
};

type ToolSession = ToolCallContext & PhoneConfirmationState & OtpSessionState & {
  /** Verified (mobile + name or date of birth): may hear and change existing bookings, reports, bills. */
  patient?: SessionPatient;
  /**
   * Everyone registered on the mobile the caller gave (a family can share one).
   * Identified by that mobile only: may make a NEW booking for any of them
   * (texted to that mobile) but hears nothing already on record.
   */
  household?: SessionPatient[];
  failedVerifications: number;
  /** Caller turns so far; undefined when the call bridge does not report them (then no confirmation gate). */
  callerTurns?: number;
  /** A booking / cancel / reschedule read back to the caller, waiting for their yes. */
  pendingChange?: { key: string; turn: number };
  /** Appointment ids already texted in this call, so a repeat does not resend. */
  smsSentFor: Set<string>;
  /** The HMS of this call's hospital (resolved on first use). */
  hms?: HmsAdapter;
};


const MAX_VERIFY_ATTEMPTS = 3;

/** Version of the hospital privacy notice the caller agreed to (PRIVACY_NOTICE_VERSION). */
function privacyNoticeVersion(): string {
  return (process.env.PRIVACY_NOTICE_VERSION || 'v1').trim().slice(0, 40);
}

const PERSONAL_DATA_TOOLS = new Set([
  'verify_patient',
  'register_patient',
  'book_appointment',
  'send_appointment_sms',
  'list_my_appointments',
  'cancel_appointment',
  'reschedule_appointment',
  'get_lab_reports',
  'get_bills',
  'request_report_otp',
  'verify_report_otp',
]);

const TOOLS: RealtimeTool[] = [
  {
    type: 'function',
    name: 'find_doctors',
    description:
      'Search the hospital doctor directory. Use for any question about which doctors or departments exist. ' +
      'Pass English terms (e.g. "Cardiology" for heart, "Orthopedics" for bones). With no arguments returns all departments.',
    parameters: {
      type: 'object',
      properties: {
        department: { type: 'string', description: 'Department or speciality in English, e.g. Cardiology.' },
        doctor_name: { type: 'string', description: 'Part of the doctor name, in English letters.' },
      },
    },
  },
  {
    type: 'function',
    name: 'get_available_slots',
    description:
      'Free appointment slots for one doctor. Give a date to check that day, or omit it to get the next available slots.',
    parameters: {
      type: 'object',
      properties: {
        doctor_id: { type: 'string', description: 'doctor_id from find_doctors.' },
        date: { type: 'string', description: 'YYYY-MM-DD. Omit for the next available days.' },
      },
      required: ['doctor_id'],
    },
  },
  {
    type: 'function',
    name: 'verify_patient',
    description:
      'Look up the caller by registered mobile number. For a NEW booking the mobile number alone is enough: call it with only phone_number. ' +
      'Only to hear, change or cancel existing appointments, or for reports and bills, also ask for the full name or date of birth and call it again with them.',
    parameters: {
      type: 'object',
      properties: {
        phone_number: { type: 'string', description: 'Registered mobile number. Omit on a phone call to use the caller ID.' },
        full_name: { type: 'string', description: 'Patient full name in English letters. Only needed for existing appointments, reports, bills.' },
        date_of_birth: { type: 'string', description: 'YYYY-MM-DD, if the caller gives it. Only needed for existing appointments, reports, bills.' },
        otp_code: { type: 'string', description: 'The 6-digit verification code the caller read out, digits only. Only after a code was sent.' },
        resend_otp: { type: 'boolean', description: 'True to send a new code when the caller did not receive it.' },
      },
    },
  },
  {
    type: 'function',
    name: 'register_patient',
    description:
      'Register a new patient when verify_patient says the number is not registered, or a family member on an already registered number ' +
      '(when book_appointment returns patient_not_on_number). ' +
      'First tell the caller, in their language, that the hospital stores their name and number to manage appointments, and get a yes.',
    parameters: {
      type: 'object',
      properties: {
        full_name: { type: 'string', description: "Only the person's name in English letters (no words like 'my name is')." },
        phone_number: {
          type: 'string',
          description: '10-digit mobile number, digits only, exactly as the caller confirmed it. Omit on a phone call to use the caller ID.',
        },
        date_of_birth: { type: 'string', description: 'YYYY-MM-DD, optional.' },
        otp_code: { type: 'string', description: 'The 6-digit verification code the caller read out, digits only. Only after a code was sent.' },
        resend_otp: { type: 'boolean', description: 'True to send a new code when the caller did not receive it.' },
      },
      required: ['full_name'],
    },
  },
  {
    type: 'function',
    name: 'book_appointment',
    description:
      'Book a slot for the patient found by verify_patient (mobile number is enough) or just registered. Only call after the caller has confirmed doctor, date and time.',
    parameters: {
      type: 'object',
      properties: {
        doctor_id: { type: 'string' },
        date: { type: 'string', description: 'YYYY-MM-DD' },
        time: { type: 'string', description: 'HH:MM, 24-hour, one of the slot times from get_available_slots.' },
        reason: { type: 'string', description: 'Short reason for visit, in English.' },
        patient_name: {
          type: 'string',
          description: 'Name of the person the appointment is for, in English letters (the caller or a family member registered on the same mobile).',
        },
      },
      required: ['doctor_id', 'date', 'time'],
    },
  },
  {
    type: 'function',
    name: 'send_appointment_sms',
    description:
      "Text the details of one of the verified patient's appointments to their registered mobile. " +
      'Call it when you tell the caller about an appointment they already have, or when they ask for the details by SMS.',
    parameters: {
      type: 'object',
      properties: { reference: { type: 'string', description: 'The 6-character booking reference.' } },
      required: ['reference'],
    },
  },
  {
    type: 'function',
    name: 'list_my_appointments',
    description: 'Upcoming appointments of the verified patient.',
    parameters: { type: 'object', properties: {} },
  },
  {
    type: 'function',
    name: 'cancel_appointment',
    description: 'Cancel one of the verified patient\'s appointments, after the caller confirms.',
    parameters: {
      type: 'object',
      properties: { reference: { type: 'string', description: 'The 6-character booking reference.' } },
      required: ['reference'],
    },
  },
  {
    type: 'function',
    name: 'reschedule_appointment',
    description: 'Move one of the verified patient\'s appointments to another free slot of the same doctor.',
    parameters: {
      type: 'object',
      properties: {
        reference: { type: 'string', description: 'The 6-character booking reference.' },
        date: { type: 'string', description: 'YYYY-MM-DD' },
        time: { type: 'string', description: 'HH:MM, 24-hour' },
      },
      required: ['reference', 'date', 'time'],
    },
  },
  {
    type: 'function',
    name: 'get_lab_reports',
    description: 'Lab report status (test, ready or not, date) for the verified patient. Never contains or reveals results.',
    parameters: { type: 'object', properties: {} },
  },
  {
    type: 'function',
    name: 'request_report_otp',
    description:
      'Text a 6-digit one-time code to the verified patient\'s registered mobile, as the first step of sending their lab report link. Results are never read aloud.',
    parameters: { type: 'object', properties: {} },
  },
  {
    type: 'function',
    name: 'verify_report_otp',
    description: 'Check the 6-digit code the caller reads out; if correct, a secure lab report link is texted to their registered mobile.',
    parameters: {
      type: 'object',
      properties: { code: { type: 'string', description: 'The 6 digits the caller said, digits only.' } },
      required: ['code'],
    },
  },
  {
    type: 'function',
    name: 'get_bills',
    description: 'Bills and dues for the verified patient.',
    parameters: { type: 'object', properties: {} },
  },
];

@Injectable()
export class HospitalToolsService implements DomainToolkit {
  readonly industry = 'healthcare';

  private readonly logger = new Logger(HospitalToolsService.name);
  private readonly sessions = new Map<string, ToolSession>();

  constructor(
    private readonly hospital: HospitalService,
    private readonly sms: SmsService,
    @InjectRepository(PatientEntity)
    private readonly patients: Repository<PatientEntity>,
    @Optional() private readonly audit?: AuditService,
    @Optional() @Inject(HmsAdapters) hms?: HmsAdapter | AdapterDirectory<HmsAdapter>,
    @Optional() private readonly labAccess?: LabReportAccessService,
    @Optional() private readonly telemetry?: TelemetryService,
    @Optional() private readonly notifier?: RemindersService,
    @Optional() private readonly otp?: PhoneOtpService,
  ) {
    // Every patient / doctor / appointment fact goes through the HMS adapter
    // of the hospital being called (its own HMS, or its rows in this
    // platform's database); see HmsAdapters.
    this.directory = asDirectory(hms ?? new DatabaseHmsAdapter(hospital, patients));
  }

  private readonly directory: AdapterDirectory<HmsAdapter>;

  /** The HMS of the session's hospital, resolved once per call. */
  private async hmsOf(session: ToolSession): Promise<HmsAdapter> {
    session.hms ??= await this.directory.forDomain(session.domainId);
    return session.hms;
  }

  /** Hospital tools apply to healthcare domains only. */
  appliesTo(domain: ToolkitDomain): boolean {
    return normalizeIndustry(domain.industryType) === 'healthcare' || /hospital|clinic/.test(domain.domainCode);
  }

  /** Without an SMS provider the SMS tool is not offered, so the assistant cannot claim it texted anyone. */
  definitions(): RealtimeTool[] {
    const smsOk = this.sms.isConfigured;
    const reportLinks = smsOk && Boolean(this.labAccess?.available);
    return TOOLS.filter((tool) => {
      if (tool.name === 'send_appointment_sms') return smsOk;
      if (tool.name === 'request_report_otp' || tool.name === 'verify_report_otp') return reportLinks;
      return true;
    });
  }

  handles(name: string): boolean {
    return TOOLS.some((tool) => tool.name === name);
  }

  /** Extra instructions that teach the model the booking workflow. */
  instructions(now = new Date()): string {
    const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
    const today = ist.toISOString().slice(0, 10);
    const weekday = ist.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
    const time = ist.toISOString().slice(11, 16);
    return [
      `Today is ${weekday}, ${today}; the time now is ${time} India time. Work out dates like "tomorrow" or "Monday" from this.`,
      'Use the tools for every fact about doctors, slots, appointments, lab reports and bills. Never invent a doctor, a time or a status.',
      'Tool arguments are always in English letters: dates as YYYY-MM-DD, times as HH:MM 24-hour, names transliterated to English.',
      'Booking flow: find the doctor, offer two or three free slots, ask for the registered mobile number and call verify_patient with just phone_number (register_patient if it is not registered), ask who the appointment is for (the patient\'s name), then call book_appointment with patient_name.',
      'book_appointment, cancel_appointment and reschedule_appointment first return needs_confirmation with read_back: read it to the caller (patient name, doctor, date and time), ask if it is correct, and stop. Only after a clear yes in the caller\'s next turn call the same tool again with exactly the same details. If they want a change, call it with the new details (a new read back).',
      'A family can share one mobile number. The patient name only picks which person on that number the booking is for; it is not a check: never refuse a new booking because a name or date of birth did not match (can_book true), and never ask for a date of birth for a new booking.',
      'If book_appointment returns patient_not_on_number, the appointment is for someone not yet registered on this number (for example a parent or child): offer to register them on the same number, read the privacy notice, get a yes, call register_patient with their full name and the same number, then book with patient_name.',
      'If book_appointment returns need_patient_name, ask whose appointment it is (full name) and call it again with patient_name.',
      'Never call book_appointment, cancel_appointment or reschedule_appointment in the same turn as verify_patient or register_patient: after verification, read back the details, stop, and wait for the caller to say yes in their next turn.',
      'To hear, cancel or reschedule existing appointments, or for lab reports and bills, the caller must be fully verified: ask for the full name or date of birth and call verify_patient with it (verified true). If no date of birth is on file, ask for the full name.',
      'Every mobile number must be proven before anything is booked, cancelled, changed or read out: after the caller confirms the number, the tool sends a 6-digit code to it (needs_otp, otp_sent). Ask the caller to read the code, then call the same tool again with the same number and otp_code. Never say or guess the code yourself. If otp_wrong, ask again; if they did not get it, call with resend_otp true. If otp_unavailable or otp_rate_limited, apologise and offer a staff member. Callers say only the 10-digit number: never ask for +91 or a country code. If the caller says something that is not a mobile number (for example 1234), the tool says it is invalid: tell them it is not a phone number and ask for their correct 10-digit mobile number.',
      'When the caller says a mobile number, call the tool with it right away; do not read it back yourself first. The tool returns needs_number_confirmation with read_back.mobile: read those digits back, wait for a yes, then call the same tool again with the same number. If a tool says the number is invalid, ask for it again digit by digit.',
      'An appointment is booked only when book_appointment returns booked true; if it returns already_booked, tell the caller they are already booked and do not book again.',
      'After booking, say who it is for, the doctor, date and time, then the 6-character reference spelled out one character at a time.',
      'A follow-up visit with the same doctor on a different date is normal: book it. Only the same doctor on the same date, or two appointments at the same date and time, is a duplicate.',
      'If book_appointment returns already_booked without existing details, say only that this number already has a booking then and offer another date or time. ' +
        'If it returns existing details (verified caller), or verify_patient shows the caller already has an appointment with the doctor they want on the date they want, do not book again: tell the caller they already have that appointment (doctor, date, time, reference)' +
        (this.sms.isConfigured ? ', call send_appointment_sms with its reference,' : '') +
        ' and offer another date or to reschedule it.',
      'For cancel_appointment or reschedule_appointment, the read_back says exactly what will change (doctor, old and new date and time): read it once and wait for a clear yes in the caller\'s next turn. Do not read the same details back twice.',
      this.sms.isConfigured
        ? this.sms.channel === 'whatsapp'
          ? 'Messages to patients go out on WhatsApp (tools still call them sms): say a WhatsApp message was sent to the registered number only when the tool result has sms_sent true; otherwise say nothing about messages. Never say SMS or text.'
          : 'Say an SMS was sent only when the tool result has sms_sent true; otherwise say nothing about SMS.'
        : 'SMS is not available on this line: never say that an SMS or message was or will be sent.',
      'When the caller asks which doctors are available, call find_doctors and name the departments first, then the doctors of the department they choose.',
      'When the caller names a body part, illness or doctor type (in whatever language they use), map it to a department and call find_doctors with it right away: heart, BP, chest pain → Cardiology; bones, joints, fracture → Orthopedics; children, baby → Pediatrics; brain, nerves, fits, headache → Neurology; skin → Dermatology; pregnancy, women → Obstetrics & Gynecology; ear, nose, throat → ENT; eyes → Ophthalmology; teeth → Dental; fever, general → General Medicine. Only offer departments that exist.',
      'Say times the way people say them, in the caller\'s language (for example "ten in the morning", not "10:00").',
      'Lab reports: tell the caller only which tests are ready. Never read or guess results or values over the phone. ' +
        (this.labAccess?.available
          ? 'To send a report, call request_report_otp, ask the caller to read the 6-digit code they receive, then call verify_report_otp; a secure link is texted to them.'
          : 'Ask them to collect the report at the hospital, or offer a staff member.'),
    ].join(' ');
  }

  /**
   * Per-call directory context, read once when the call starts:
   * - `instructions`: the real departments and doctors, so the assistant never
   *   names one that does not exist (it invented departments without this).
   * - `vocabulary`: the same names for the speech-to-text model, so they are
   *   spelled the way the directory has them.
   */
  async directoryContext(key: string): Promise<{ instructions: string; vocabulary: string }> {
    const session = this.sessions.get(key);
    const organizationName = session?.organizationName ?? '';
    try {
      if (!session) throw new Error('No active call session.');
      const doctors = await (await this.hmsOf(session)).listDoctors();
      const byDepartment = new Map<string, string[]>();
      for (const doctor of doctors) {
        const department = String(doctor.departmentName);
        byDepartment.set(department, [...(byDepartment.get(department) || []), String(doctor.doctorName)]);
      }
      const departments = [...byDepartment.keys()].sort();
      if (!departments.length) {
        return {
          instructions: 'The doctor directory is empty: tell callers booking is not available yet and offer a staff member.',
          vocabulary: `${organizationName}.`,
        };
      }
      const listing = departments.map((department) => `${department}: ${byDepartment.get(department)!.join(', ')}`).join('; ');
      return {
        instructions:
          `The hospital has exactly these departments and doctors — ${listing}. ` +
          'Never mention any other department or doctor. Use find_doctors for doctor_id and details before checking slots.',
        // Names only. Describing the call ("...in English or Tamil") makes
        // whisper translate English speech into Tamil — measured, do not add it.
        vocabulary: [
          `${organizationName}.`,
          `Departments: ${departments.join(', ')}.`,
          `Doctors: ${doctors.slice(0, 40).map((doctor) => String(doctor.doctorName)).join(', ')}.`,
        ].join(' '),
      };
    } catch {
      return { instructions: 'Use find_doctors for every question about departments or doctors.', vocabulary: `${organizationName}.` };
    }
  }

  startSession(key: string, context: ToolCallContext): void {
    this.sessions.set(key, { ...context, failedVerifications: 0, smsSentFor: new Set() });
  }

  endSession(key: string): void {
    this.sessions.delete(key);
  }

  /** The caller started speaking (a new caller turn). */
  noteCallerTurn(key: string): void {
    const session = this.sessions.get(key);
    if (session) session.callerTurns = (session.callerTurns ?? 0) + 1;
  }

  /**
   * Booking, cancelling and rescheduling happen only after the caller heard
   * exactly what will change and said yes: the first call returns what to read
   * back; the same request again, from a LATER caller turn, goes through. This
   * holds even when the model skips the read-back on its own.
   */
  private confirmationGate(session: ToolSession, key: string, readBack: Record<string, unknown>): ToolResult | null {
    if (session.callerTurns === undefined) return null;
    const pending = session.pendingChange;
    if (pending && pending.key === key && session.callerTurns > pending.turn) {
      session.pendingChange = undefined;
      return null;
    }
    session.pendingChange = { key, turn: session.callerTurns };
    return {
      ok: false,
      needs_confirmation: true,
      read_back: readBack,
      message:
        'Not done yet. Read read_back to the caller in their language and ask if it is correct. Stop and wait. ' +
        'Only after a clear yes in their next turn, call the same tool again with exactly the same details.',
    };
  }

  /** Run one tool call. Never throws: errors come back as `{ ok: false, error }`. */
  async execute(key: string, name: string, args: Record<string, any>): Promise<ToolResult> {
    const session = this.sessions.get(key);
    if (!session) return { ok: false, error: 'No active call session.' };

    const started = Date.now();
    try {
      const result = await this.run(session, name, args);
      this.auditToolCall(session, name, result);
      this.telemetry?.metric('tool.duration_ms', Date.now() - started, { tool: name, ok: result.ok !== false });
      if (name === 'book_appointment') this.telemetry?.event(result.booked ? 'booking.success' : 'booking.not_booked', { reason: result.already_booked ? 'already_booked' : result.ok === false ? 'error' : 'ok' });
      return result;
    } catch (error: any) {
      this.logger.warn(`Tool ${name} failed: ${error?.message || error}`);
      this.auditToolCall(session, name, { ok: false, error: 'exception' });
      this.telemetry?.metric('tool.duration_ms', Date.now() - started, { tool: name, ok: false });
      this.telemetry?.event('tool.failure', { tool: name, kind: error instanceof HmsError ? error.kind : 'exception' });
      if (error instanceof HmsError && (error.kind === 'conflict' || error.kind === 'not_found' || error.kind === 'invalid_request')) {
        return { ok: false, error: error.toToolMessage() };
      }
      // system_error lets the call bridge count repeated system failures and hand over.
      return { ok: false, system_error: true, error: 'The hospital system could not complete this request. Apologise and offer a staff member.' };
    }
  }

  /**
   * Tools that read or change a patient's data are audited with the caller as
   * actor (masked number) and the patient as resource. Directory lookups are not.
   */
  private auditToolCall(session: ToolSession, name: string, result: ToolResult): void {
    if (!this.audit || !PERSONAL_DATA_TOOLS.has(name)) return;
    const changes = name === 'register_patient' || name === 'book_appointment' || name === 'cancel_appointment' || name === 'reschedule_appointment';
    this.audit.record({
      action: `ivr_tool.${name}`,
      resourceType: 'patient',
      resourceId: session.patient?.patientId ?? session.household?.[0]?.patientId ?? '-',
      category: changes ? 'data_change' : 'data_access',
      outcome: result.ok === false ? (result.needs_verification || result.locked ? 'denied' : 'failure') : 'success',
      actor: { type: 'caller', id: session.callerPhone ? maskPhone(session.callerPhone) : `conversation:${session.conversationId ?? '-'}` },
      metadata: {
        conversationId: session.conversationId,
        verified: result.verified,
        reference: result.reference,
        attemptsLeft: result.attempts_left,
      },
    });
  }

  private async run(session: ToolSession, name: string, args: Record<string, any>): Promise<ToolResult> {
    switch (name) {
      case 'find_doctors':
        return await this.findDoctors(await this.hmsOf(session), args);
      case 'get_available_slots':
        return await this.availableSlots(await this.hmsOf(session), String(args.doctor_id || ''), args.date);
      case 'verify_patient':
        return await this.verifyPatient(session, args);
      case 'register_patient':
        return await this.registerPatient(session, args);
      case 'book_appointment':
        return await this.book(session, args);
      case 'list_my_appointments':
        return await this.myAppointments(session);
      case 'send_appointment_sms':
        return await this.textAppointment(session, String(args.reference || ''));
      case 'cancel_appointment':
        return await this.cancel(session, String(args.reference || ''));
      case 'reschedule_appointment':
        return await this.reschedule(session, args);
      case 'get_lab_reports':
        return await this.labReports(session);
      case 'get_bills':
        return await this.bills(session);
      case 'request_report_otp': {
        const blocked = this.requirePatient(session);
        if (blocked) return blocked;
        if (!this.labAccess?.available) return { ok: false, error: 'Secure report links are not available on this line.' };
        const patient = await (await this.hmsOf(session)).getPatient(session.patient!.patientId).catch(() => null);
        return this.labAccess.requestOtp(patient ?? { ...session.patient!, dateOfBirth: null }, session.conversationId);
      }
      case 'verify_report_otp': {
        const blocked = this.requirePatient(session);
        if (blocked) return blocked;
        if (!this.labAccess?.available) return { ok: false, error: 'Secure report links are not available on this line.' };
        return this.labAccess.verifyOtpAndSendLink({ ...session.patient!, dateOfBirth: null }, String(args.code || ''), session.conversationId, undefined, session.domainId);
      }
      default:
        return { ok: false, error: `Unknown tool ${name}.` };
    }
  }

  /* ───────────────────────────── directory ───────────────────────────── */

  private async findDoctors(hms: HmsAdapter, args: Record<string, any>): Promise<ToolResult> {
    const doctors = await hms.listDoctors();
    const departments = [...new Set(doctors.map((doctor) => String(doctor.departmentName)))].sort();
    const department = String(args.department || '').trim();
    const doctorName = String(args.doctor_name || '').trim();

    if (!department && !doctorName) {
      return { ok: true, departments };
    }

    const matches = doctors.filter(
      (doctor) =>
        (!department || termMatches(department, [doctor.departmentName, doctor.specialization])) &&
        (!doctorName || termMatches(doctorName, [doctor.doctorName])),
    );

    if (matches.length === 0) {
      return { ok: true, doctors: [], message: 'No matching doctor.', departments };
    }
    return {
      ok: true,
      doctors: matches.slice(0, 8).map((doctor) => ({
        doctor_id: doctor.doctorId,
        name: doctor.doctorName,
        specialization: doctor.specialization,
        department: doctor.departmentName,
        consultation_fee: doctor.consultationFee ? Number(doctor.consultationFee) : null,
      })),
      more: Math.max(0, matches.length - 8),
    };
  }

  private async availableSlots(hms: HmsAdapter, doctorRef: string, date?: string): Promise<ToolResult> {
    if (!doctorRef) return { ok: false, error: 'doctor_id is required.' };
    // The model sometimes passes a made-up id or the doctor's name instead of
    // the id from find_doctors; resolve it rather than hitting the database
    // with an invalid GUID.
    const doctors = await hms.listDoctors();
    const doctor =
      doctors.find((item) => String(item.doctorId).toLowerCase() === doctorRef.toLowerCase()) ??
      (/^[0-9a-f-]{36}$/i.test(doctorRef)
        ? undefined
        : doctors.find((item) => namesMatch(doctorRef, String(item.doctorName))));
    if (!doctor) return { ok: false, error: 'Unknown doctor. Call find_doctors and use its doctor_id.' };
    const doctorId = String(doctor.doctorId);
    const all = await hms.getDoctorSlots(doctorId);
    const today = upcomingIstDates(1)[0];
    const nowTime = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(11, 16);

    const open = all
      .map((slot) => ({
        date: toDateOnly(slot.scheduleDate),
        time: toTimeText(slot.startTime).slice(0, 5),
        seats: slot.availableSlots,
      }))
      // Skip full slots and slots that already started today.
      .filter((slot) => slot.seats > 0 && (slot.date > today || (slot.date === today && slot.time > nowTime)));

    const who = { doctor_id: doctorId, doctor: String(doctor.doctorName) };
    if (date) {
      const sameDay = open.filter((slot) => slot.date === date);
      if (sameDay.length) return { ok: true, ...who, date, slots: sameDay.map(({ time, seats }) => ({ time, seats })) };
      return {
        ok: true,
        ...who,
        date,
        slots: [],
        message: 'No free slot that day.',
        next_available: open.slice(0, 4),
      };
    }
    return { ok: true, ...who, next_available: open.slice(0, 6) };
  }

  /* ───────────────────────────── identity ───────────────────────────── */

  private async verifyPatient(session: ToolSession, args: Record<string, any>): Promise<ToolResult> {
    if (session.failedVerifications >= MAX_VERIFY_ATTEMPTS) {
      return {
        ok: false,
        verified: false,
        locked: true,
        can_book: Boolean(session.household?.length),
        error:
          'Too many failed attempts: existing records cannot be shared on this call. Offer to connect a staff member.' +
          (session.household?.length ? ' A new booking for the registered number can still go ahead.' : ''),
      };
    }
    const phone = String(args.phone_number || session.callerPhone || '').trim();
    if (!phone) return { ok: false, verified: false, error: 'Ask the caller for their registered mobile number.' };
    const checked = normalizeMobile(phone);
    if (!checked.ok) {
      return { ok: false, verified: false, invalid_phone: true, error: `${checked.reason} That is not a valid mobile number. Tell the caller so and ask for their correct 10-digit mobile number (Indian mobiles start with 6, 7, 8 or 9; no +91 needed), digit by digit.` };
    }
    // A number the caller said is read back and confirmed before it is used.
    const unconfirmed = confirmSpokenNumber(session, checked.e164, Boolean(String(args.phone_number || '').trim()));
    if (unconfirmed) return unconfirmed;
    // Then a one-time code proves the caller has that phone.
    const unproven = await this.otp?.require(session, checked.e164, { code: args.otp_code, resend: Boolean(args.resend_otp) });
    if (unproven) return unproven;

    const household = (await this.householdFor(await this.hmsOf(session), checked.e164)).map(toSessionPatient);
    if (!household.length) {
      return { ok: true, verified: false, registered: false, message: 'This number is not registered. Offer to register.' };
    }

    // The registered mobile is enough for a NEW booking (confirmation goes to
    // that mobile), for anyone registered on it — a family can share a number.
    // Hearing or changing what is already on record needs name or date of birth.
    session.household = household;
    const identifiedOnly = (message: string, extra: ToolResult = {}): ToolResult => ({
      ok: true,
      registered: true,
      identified: true,
      verified: false,
      can_book: true,
      ...extra,
      message:
        `${message} A new booking can go ahead: ask who the appointment is for and pass their name as patient_name to book_appointment. ` +
        'Do not share existing appointments, reports or bills, or cancel or reschedule, until verified.',
    });

    const dob = String(args.date_of_birth || '').trim();
    const name = String(args.full_name || '').trim();
    if (!dob && !name) {
      return identifiedOnly(
        'Number is registered. For existing appointments, reports or bills, ask the patient full name or date of birth and call verify_patient again.',
      );
    }

    let patient: SessionPatient | undefined;
    if (name) {
      const pick = pickPatientByName(household, name);
      if (pick.ambiguous) {
        return identifiedOnly('More than one patient on this number fits that name. Ask for the full name.', { need_full_name: true });
      }
      patient = pick.match;
      // A date of birth, when both given and on file, must agree as well.
      const storedDob = patient ? dobOf(patient) : '';
      if (patient && dob && storedDob && storedDob !== dob) patient = undefined;
    } else {
      const withDob = household.filter((member) => dobOf(member));
      // No date of birth on file: a date of birth alone cannot be checked, and
      // that is not the caller's mistake, so it is not counted as a failed attempt.
      if (!withDob.length) {
        return identifiedOnly('No date of birth is on file for this number. If they need existing records, ask for the full name instead.', {
          need_full_name: true,
        });
      }
      const byDob = withDob.filter((member) => dobOf(member) === dob);
      patient = byDob.length === 1 ? byDob[0] : undefined;
    }

    if (!patient) {
      session.failedVerifications += 1;
      return identifiedOnly('Name or date of birth does not match our records for this number.', {
        attempts_left: Math.max(0, MAX_VERIFY_ATTEMPTS - session.failedVerifications),
      });
    }

    session.patient = patient;
    const upcoming = await (await this.hmsOf(session)).listUpcomingAppointmentsForPatient(patient.patientId).catch(() => []);
    return {
      ok: true,
      verified: true,
      patient_name: patient.fullName,
      // Lets the assistant say "you already have an appointment with …" up front.
      upcoming_appointments: upcoming.slice(0, 3).map((row: any) => describeAppointment(row)),
    };
  }

  /** Everyone registered on this mobile (the adapter may only know one). */
  private async householdFor(hms: HmsAdapter, e164: string): Promise<HmsPatient[]> {
    if (hms.findPatientsByPhone) return hms.findPatientsByPhone(e164);
    const one = await hms.findPatientByPhone(e164);
    return one ? [one] : [];
  }

  private async registerPatient(session: ToolSession, args: Record<string, any>): Promise<ToolResult> {
    const fullName = String(args.full_name || '').trim();
    const phone = String(args.phone_number || session.callerPhone || '').trim();
    if (fullName.length < 2) return { ok: false, error: 'Ask for the full name.' };
    const checked = normalizeMobile(phone);
    if (!checked.ok) {
      return { ok: false, invalid_phone: true, error: `${checked.reason} That is not a valid mobile number. Tell the caller so and ask for their correct 10-digit mobile number (Indian mobiles start with 6, 7, 8 or 9; no +91 needed), digit by digit.` };
    }
    const unconfirmed = confirmSpokenNumber(session, checked.e164, Boolean(String(args.phone_number || '').trim()));
    if (unconfirmed) return unconfirmed;
    // Then a one-time code proves the caller has that phone.
    const unproven = await this.otp?.require(session, checked.e164, { code: args.otp_code, resend: Boolean(args.resend_otp) });
    if (unproven) return unproven;

    // A family can share one mobile: a new name on a registered number is a new
    // patient. The same name again is the existing patient, not a duplicate.
    const household = (await this.householdFor(await this.hmsOf(session), checked.e164)).map(toSessionPatient);
    session.household = household.length ? household : session.household;
    const pick = pickPatientByName(household, fullName);
    if (pick.match || pick.ambiguous) {
      return {
        ok: true,
        already_registered: true,
        can_book: true,
        message: 'This person is already registered on this number. Do not register again; book with patient_name.',
      };
    }

    const patient = await (await this.hmsOf(session)).createPatient({
      fullName,
      phoneNumber: checked.e164,
      dateOfBirth: /^\d{4}-\d{2}-\d{2}$/.test(String(args.date_of_birth || '')) ? args.date_of_birth : undefined,
      // The assistant reads the privacy notice before registering (see instructions()).
      consentRecordedAt: new Date(),
      consentSource: 'ivr_call',
      privacyNoticeVersion: privacyNoticeVersion(),
    } as any);
    const created = toSessionPatient(patient);
    session.household = [...household, created];
    // A brand-new patient has no records yet, so they count as verified — but
    // a caller already verified as someone else keeps that verification.
    if (!session.patient) session.patient = created;
    return {
      ok: true,
      registered: true,
      can_book: true,
      verified: session.patient.patientId === created.patientId,
      family_member: household.length > 0,
      patient_name: patient.fullName,
      // Lets the assistant confirm the number that was saved.
      mobile_last_digits: checked.last10.slice(-4),
    };
  }

  /** Who is this booking for? The named family member on the identified mobile. */
  private bookingPatient(session: ToolSession, name: string): { patient: SessionPatient } | { refusal: ToolResult } {
    const household = session.household ?? (session.patient ? [session.patient] : []);
    if (!household.length) {
      return {
        refusal: {
          ok: false,
          needs_verification: true,
          error: 'Ask for the registered mobile number and call verify_patient with it (register_patient if it is not registered).',
        },
      };
    }
    if (!name) {
      if (session.patient) return { patient: session.patient };
      if (household.length === 1) return { patient: household[0] };
      return { refusal: { ok: false, need_patient_name: true, error: 'Ask who the appointment is for and pass their name as patient_name.' } };
    }
    if (session.patient && isNamedPatient(name, session.patient.fullName)) return { patient: session.patient };
    const pick = pickPatientByName(household, name);
    if (pick.match) return { patient: pick.match };
    if (pick.ambiguous) {
      return { refusal: { ok: false, need_patient_name: true, error: 'More than one patient on this number fits that name. Ask for the full name.' } };
    }
    return {
      refusal: {
        ok: false,
        patient_not_on_number: true,
        error:
          `No patient named ${name} is registered on this mobile number. If the appointment is for a family member, ` +
          'read the privacy notice, get a yes, and call register_patient with their full name (same mobile number), then book with patient_name.',
      },
    };
  }

  private requirePatient(session: ToolSession): ToolResult | null {
    return session.patient
      ? null
      : { ok: false, needs_verification: true, error: 'Verify the patient first with verify_patient.' };
  }

  /* ───────────────────────────── appointments ───────────────────────────── */

  private async book(session: ToolSession, args: Record<string, any>): Promise<ToolResult> {
    // A new booking needs only the registered mobile (identified), not full
    // verification, and may be for any family member registered on it.
    const target = this.bookingPatient(session, String(args.patient_name || '').trim());
    if ('refusal' in target) return target.refusal;
    const patient = target.patient;
    const verified = session.patient?.patientId === patient.patientId;
    // On a shared family number the SMS says whose booking it is.
    const forWhom = (session.household?.length ?? 0) > 1 ? ` for ${patient.fullName}` : '';

    const doctor = (await (await this.hmsOf(session)).listDoctors()).find(
      (item) => String(item.doctorId).toLowerCase() === String(args.doctor_id || '').toLowerCase(),
    );
    if (!doctor) return { ok: false, error: 'Unknown doctor_id; call find_doctors again.' };

    const date = String(args.date || '');
    const time = String(args.time || '').slice(0, 5);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
      return { ok: false, error: 'date must be YYYY-MM-DD and time HH:MM.' };
    }

    // Same patient already has this doctor on this date (or another doctor at
    // this exact date and time): say so, and text the existing booking instead
    // of creating a duplicate. The same doctor on another date is a normal
    // follow-up visit and is booked.
    const existing = await (await this.hmsOf(session)).findConflictingAppointment(patient.patientId, doctor.doctorId, date, time);
    if (existing) {
      const details = describeAppointment(existing);
      const sms = await this.textOnce(
        session,
        patient,
        existing.appointmentId,
        `${session.organizationName}: you already have an appointment${forWhom} with ${details.doctor} (${details.department}) on ` +
          `${details.date} at ${details.time}. Ref ${details.reference}. To change it, call us.`,
        { key: 'appointment_details', vars: messageVars(session, patient, details) },
      );
      const smsSent = sms === 'sent' || sms === 'already_sent';
      if (!verified) {
        // Identified by mobile only: say that it is already booked, not what is booked.
        return {
          ok: false,
          already_booked: true,
          same_doctor: Boolean(existing.sameDoctor),
          sms,
          sms_sent: smsSent,
          message:
            (existing.sameDoctor
              ? 'This patient already has an appointment with this doctor on this date. One visit per doctor per day: offer a different DATE, never another time on the same date.'
              : 'This patient already has another appointment at this date and time. Offer a different time.') +
            (smsSent ? ' The existing booking was texted to the registered mobile.' : '') +
            ' Do not read out the existing booking unless the caller is verified with full name or date of birth.',
        };
      }
      return {
        ok: false,
        already_booked: true,
        same_doctor: Boolean(existing.sameDoctor),
        existing: details,
        sms,
        sms_sent: smsSent,
        message: existing.sameDoctor
          ? 'The patient already has an appointment with this doctor on this date. Tell them the existing booking; offer a different DATE (never another time that day) or to reschedule it.'
          : 'The patient already has another appointment at this date and time. Offer a different time.',
      };
    }

    const gate = this.confirmationGate(session, ['book', patient.patientId, doctor.doctorId, date, time].join('|').toLowerCase(), {
      // The name the caller gave (not more of the record) unless they are verified.
      patient: String(args.patient_name || '').trim() || (verified ? patient.fullName : undefined),
      doctor: doctor.doctorName,
      department: doctor.departmentName,
      date,
      time,
    });
    if (gate) return gate;

    const appointment = await (await this.hmsOf(session)).createAppointment({
      patientId: patient.patientId,
      doctorId: doctor.doctorId,
      departmentId: doctor.departmentId,
      appointmentDate: date,
      appointmentTime: time,
      reasonForVisit: args.reason ? String(args.reason).slice(0, 250) : undefined,
      conversationId: session.conversationId,
      // Same call, patient, doctor and slot = the same booking, even if the model repeats the call.
      idempotencyKey: idempotencyKey(session.conversationId, patient.patientId, doctor.doctorId, date, time),
    });

    const reference = referenceOf(appointment.appointmentCode);
    const sms = await this.textOnce(
      session,
      patient,
      appointment.appointmentId,
      `${session.organizationName}: appointment confirmed${forWhom} with ${doctor.doctorName} (${doctor.departmentName}) on ` +
        `${date} at ${time}. Ref ${reference}. To cancel or change, call us.`,
      {
        key: 'booking_confirmed',
        vars: messageVars(session, patient, { doctor: doctor.doctorName, department: doctor.departmentName, date, time, reference }),
      },
      `booking_confirmation:${String(appointment.appointmentId).toLowerCase()}`,
    );

    return {
      ok: true,
      booked: true,
      reference,
      // The name the caller gave (not more of the record) unless they are verified.
      booked_for: String(args.patient_name || '').trim() || (verified ? patient.fullName : undefined),
      doctor: doctor.doctorName,
      department: doctor.departmentName,
      date,
      time,
      sms,
      sms_sent: sms === 'sent' || sms === 'already_sent',
    };
  }

  /**
   * Text the patient (verified or identified by mobile) once per appointment per call; returns the SMS
   * status. With the notifier the message is logged (Reminders page) with its
   * delivery status, and `once` makes it at-most-once across calls too
   * (used for the booking confirmation).
   */
  private async textOnce(
    session: ToolSession,
    recipient: SessionPatient,
    appointmentId: string,
    body: string,
    message: { key: 'booking_confirmed' | 'appointment_details'; vars: Record<string, string> },
    once?: string,
  ): Promise<string> {
    const key = String(appointmentId).toLowerCase();
    if (session.smsSentFor.has(key)) return 'already_sent';
    // recipient: a patient on record, so always their registered mobile, never a number the caller just said.
    if (this.notifier) {
      const status = await this.notifier.sendTracked({
        type: message.key,
        dedupeKey: once ?? `appointment_details:${key}:${session.conversationId ?? Date.now()}`,
        to: recipient.phoneNumber,
        body,
        vars: message.vars,
        patientId: recipient.patientId,
        appointmentId,
        domainId: session.domainId,
      });
      if (status === 'sent' || status === 'already_sent') session.smsSentFor.add(key);
      return status;
    }
    const result = await this.sms.send(recipient.phoneNumber, body, { templateKey: message.key, vars: message.vars });
    if (result.status === 'sent') session.smsSentFor.add(key);
    if (result.status !== 'sent') {
      this.logger.log(`SMS to patient not sent (${result.status}): ${'reason' in result ? result.reason : 'error' in result ? result.error : ''}`);
    }
    return result.status;
  }

  private async myAppointments(session: ToolSession): Promise<ToolResult> {
    const blocked = this.requirePatient(session);
    if (blocked) return blocked;
    const rows = await (await this.hmsOf(session)).listUpcomingAppointmentsForPatient(session.patient!.patientId);
    return {
      ok: true,
      appointments: rows.slice(0, 5).map((row) => ({ ...describeAppointment(row), status: row.appointmentStatus })),
    };
  }

  private async textAppointment(session: ToolSession, reference: string): Promise<ToolResult> {
    const blocked = this.requirePatient(session);
    if (blocked) return blocked;
    const appointment = await (await this.hmsOf(session)).findPatientAppointmentByReference(session.patient!.patientId, reference);
    if (!appointment) return { ok: false, error: 'No appointment with that reference for this patient.' };
    const details = describeAppointment(await (await this.hmsOf(session)).getAppointment(appointment.appointmentId));
    const sms = await this.textOnce(
      session,
      session.patient!,
      appointment.appointmentId,
      `${session.organizationName}: your appointment with ${details.doctor} (${details.department}) is on ` +
        `${details.date} at ${details.time}. Ref ${details.reference}. To change it, call us.`,
      { key: 'appointment_details', vars: messageVars(session, session.patient!, details) },
    );
    return { ok: true, reference: details.reference, sms, sms_sent: sms === 'sent' || sms === 'already_sent' };
  }

  private async cancel(session: ToolSession, reference: string): Promise<ToolResult> {
    const blocked = this.requirePatient(session);
    if (blocked) return blocked;
    const appointment = await (await this.hmsOf(session)).findPatientAppointmentByReference(session.patient!.patientId, reference);
    if (!appointment) return { ok: false, error: 'No appointment with that reference for this patient.' };
    const current = describeAppointment(appointment);
    const gate = this.confirmationGate(session, `cancel|${appointment.appointmentId}`.toLowerCase(), { action: 'cancel', ...current });
    if (gate) return gate;
    await (await this.hmsOf(session)).cancelAppointment(appointment.appointmentId);
    return { ok: true, cancelled: true, reference: referenceOf(appointment.appointmentCode) };
  }

  private async reschedule(session: ToolSession, args: Record<string, any>): Promise<ToolResult> {
    const blocked = this.requirePatient(session);
    if (blocked) return blocked;
    const appointment = await (await this.hmsOf(session)).findPatientAppointmentByReference(
      session.patient!.patientId,
      String(args.reference || ''),
    );
    if (!appointment) return { ok: false, error: 'No appointment with that reference for this patient.' };
    const date = String(args.date || '');
    const time = String(args.time || '').slice(0, 5);
    if (appointment.doctorId) {
      const clash = await (await this.hmsOf(session)).findConflictingAppointment(
        session.patient!.patientId,
        appointment.doctorId,
        date,
        time,
        appointment.appointmentId,
      );
      if (clash) {
        return {
          ok: false,
          already_booked: true,
          same_doctor: Boolean(clash.sameDoctor),
          existing: describeAppointment(clash),
          message: clash.sameDoctor
            ? 'The patient already has an appointment with this doctor on that date. Do not move this one there; offer another date.'
            : 'The patient already has another appointment at that date and time. Offer a different time.',
        };
      }
    }
    const gate = this.confirmationGate(session, ['reschedule', appointment.appointmentId, date, time].join('|').toLowerCase(), {
      action: 'reschedule',
      ...describeAppointment(appointment),
      new_date: date,
      new_time: time,
    });
    if (gate) return gate;
    const updated = await (await this.hmsOf(session)).rescheduleAppointment(appointment.appointmentId, {
      appointmentDate: date,
      appointmentTime: time,
    });
    return {
      ok: true,
      rescheduled: true,
      reference: referenceOf(appointment.appointmentCode),
      date: toDateOnly(updated.appointmentDate),
      time: toTimeText(updated.appointmentTime).slice(0, 5),
    };
  }

  /* ───────────────────────────── reports & bills ───────────────────────────── */

  private async labReports(session: ToolSession): Promise<ToolResult> {
    const blocked = this.requirePatient(session);
    if (blocked) return blocked;
    const reports = await (await this.hmsOf(session)).getLabReports(session.patient!.patientCode);
    // Results are never given to the voice model: only test, status and date.
    const ready = reports.some((report) => isReady(report.reportStatus));
    return {
      ok: true,
      reports: reports.slice(0, 5).map((report) => ({
        test: report.testName,
        status: report.reportStatus,
        report_ready: isReady(report.reportStatus),
        date: report.reportDate ? toDateOnly(report.reportDate as any) : null,
      })),
      message: ready
        ? this.labAccess?.available
          ? 'Never read results over the phone. Offer to text a secure link: call request_report_otp.'
          : 'Never read results over the phone. Ask the caller to collect the report at the hospital or offer a staff member.'
        : 'Tell the caller the status only.',
    };
  }

  private async bills(session: ToolSession): Promise<ToolResult> {
    const blocked = this.requirePatient(session);
    if (blocked) return blocked;
    const bills = await (await this.hmsOf(session)).getBilling(session.patient!.patientCode);
    return {
      ok: true,
      bills: bills.slice(0, 5).map((bill) => ({
        invoice: bill.invoiceNumber,
        total: Number(bill.totalAmount),
        paid: Number(bill.paidAmount),
        due: Number(bill.totalAmount) - Number(bill.paidAmount),
        status: bill.billingStatus,
        due_date: bill.dueDate ? toDateOnly(bill.dueDate) : null,
      })),
    };
  }
}

/* ───────────────────────────── matching helpers ───────────────────────────── */

/** What the assistant (and the SMS) says about one appointment row. */
function describeAppointment(row: any): { reference: string; doctor: string; department: string; date: string; time: string } {
  return {
    reference: referenceOf(row.appointmentCode),
    doctor: String(row.doctorName ?? ''),
    department: String(row.departmentName ?? ''),
    date: toDateOnly(row.appointmentDate),
    time: toTimeText(row.appointmentTime).slice(0, 5),
  };
}

export { referenceOf } from './booking-reference';

function words(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/\bdr\.?\s*/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 3);
}

/**
 * "cardiologist" should find "Cardiology", "ortho" should find "Orthopedics":
 * compare on a shared stem of at least 5 letters (or a whole short word).
 */
export function termMatches(term: string, fields: unknown[]): boolean {
  const haystack = fields.map((field) => String(field ?? '').toLowerCase()).join(' ');
  return words(term).some((word) => {
    const stem = word.length > 5 ? word.slice(0, 5) : word;
    return haystack.includes(stem);
  });
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

/**
 * Spoken names come back transliterated ("Lakshmi" / "Laxmi"), so a name
 * matches when one of its words equals, or is one edit away from, a word of
 * the registered name (words of 4+ letters only, to avoid trivial matches).
 */
export function namesMatch(spoken: string, registered: string): boolean {
  const said = words(spoken).filter((word) => word.length >= 4);
  const onFile = words(registered).filter((word) => word.length >= 4);
  return said.some((a) => onFile.some((b) => a === b || (Math.min(a.length, b.length) >= 5 && editDistance(a, b) <= 1)));
}

function toSessionPatient(patient: HmsPatient | SessionPatient): SessionPatient {
  return {
    patientId: patient.patientId,
    patientCode: patient.patientCode,
    fullName: patient.fullName,
    phoneNumber: patient.phoneNumber,
    dateOfBirth: (patient as any).dateOfBirth ?? null,
  };
}

function dobOf(patient: SessionPatient): string {
  return patient.dateOfBirth ? toDateOnly(patient.dateOfBirth as any) : '';
}

/** Values of the appointment message templates (see notification-templates.ts). */
function messageVars(
  session: ToolSession,
  patient: SessionPatient,
  details: { doctor: string; department: string; date: string; time: string; reference: string },
): Record<string, string> {
  return {
    org: session.organizationName || 'Hospital',
    patient: patient.fullName,
    doctor: details.doctor,
    department: details.department,
    date: details.date,
    time: details.time,
    ref: details.reference,
  };
}
