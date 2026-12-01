/**
 * Provider-independent contract between the voice assistant's hospital tools
 * and a Hospital Management System (HMS).
 *
 * Shapes match what HospitalToolsService already used from HospitalService,
 * so the database adapter is a thin pass-through and an external HMS adapter
 * only has to map its own API onto these fields.
 */

export type HmsPatient = {
  patientId: string;
  patientCode: string;
  fullName: string;
  phoneNumber: string;
  dateOfBirth: string | null;
};

export type HmsDoctor = {
  doctorId: string;
  doctorName: string;
  departmentId: string;
  departmentName: string;
  specialization: string | null;
  consultationFee: number | null;
};

export type HmsSlot = { scheduleDate: string | Date; startTime: string | Date; availableSlots: number };

export type HmsAppointment = {
  appointmentId: string;
  appointmentCode: string;
  doctorId?: string;
  doctorName?: string;
  departmentName?: string;
  appointmentDate: string | Date;
  appointmentTime: string | Date;
  appointmentStatus?: string;
};

export type HmsLabReport = {
  reportNumber?: string;
  testName: string;
  reportStatus: string;
  /** Result text: only ever shown on the secure report page, never spoken. */
  resultSummary: string | null;
  reportDate: string | Date | null;
};

export type HmsBill = {
  invoiceNumber: string;
  totalAmount: number;
  paidAmount: number;
  billingStatus: string;
  dueDate: string | Date | null;
};

/** An upcoming appointment with what a reminder needs. */
export type HmsReminderRow = {
  appointmentId: string;
  appointmentCode: string;
  appointmentDate: string;
  appointmentTime: string;
  patientId: string;
  patientName: string;
  phoneNumber: string;
  doctorName: string;
  departmentName: string;
  /** Patient preferences when the HMS knows them (database provider). */
  smsOptIn?: boolean;
  voiceOptIn?: boolean;
};

export type HmsHealth = { provider: string; ok: boolean; latencyMs: number; detail?: string };

export interface HmsAdapter {
  readonly provider: string;
  findPatientByPhone(phone: string): Promise<HmsPatient | null>;
  /** Every patient registered on this mobile (a family can share one number), oldest first. */
  findPatientsByPhone?(phone: string): Promise<HmsPatient[]>;
  getPatient(patientId: string): Promise<HmsPatient | null>;
  createPatient(input: {
    fullName: string;
    phoneNumber: string;
    dateOfBirth?: string;
    consentRecordedAt?: Date;
    consentSource?: string;
    privacyNoticeVersion?: string;
  }): Promise<HmsPatient>;
  listDoctors(): Promise<HmsDoctor[]>;
  getDoctorSlots(doctorId: string): Promise<HmsSlot[]>;
  listUpcomingAppointmentsForPatient(patientId: string): Promise<HmsAppointment[]>;
  /**
   * An active booking with the same doctor on the same date (sameDoctor), or
   * with any doctor at the same date and time. Another date with the same
   * doctor is not a conflict (see booking-rules.ts). `excludeAppointmentId`:
   * the appointment being moved, which must not conflict with itself.
   */
  findConflictingAppointment(
    patientId: string,
    doctorId: string,
    date: string,
    time: string,
    excludeAppointmentId?: string,
  ): Promise<(HmsAppointment & { sameDoctor: boolean }) | null>;
  /** `idempotencyKey`: the same key always yields the same booking. */
  createAppointment(input: {
    patientId: string;
    doctorId: string;
    departmentId: string;
    appointmentDate: string;
    appointmentTime: string;
    reasonForVisit?: string;
    conversationId?: string;
    idempotencyKey: string;
  }): Promise<HmsAppointment>;
  findPatientAppointmentByReference(patientId: string, reference: string): Promise<HmsAppointment | null>;
  getAppointment(appointmentId: string): Promise<HmsAppointment>;
  cancelAppointment(appointmentId: string): Promise<void>;
  rescheduleAppointment(appointmentId: string, change: { appointmentDate: string; appointmentTime: string }): Promise<HmsAppointment>;
  getLabReports(patientCode: string): Promise<HmsLabReport[]>;
  getBilling(patientCode: string): Promise<HmsBill[]>;
  /** Booked / rescheduled appointments with date in [fromDate, toDate] (YYYY-MM-DD). */
  listAppointmentsForReminders(fromDate: string, toDate: string): Promise<HmsReminderRow[]>;
  health(): Promise<HmsHealth>;
}

export const HMS_ADAPTER = Symbol('HMS_ADAPTER');

export type HmsErrorKind = 'unavailable' | 'auth' | 'not_found' | 'conflict' | 'invalid_request' | 'bad_response';

/** Error from an HMS call, already mapped to what the assistant can say. */
export class HmsError extends Error {
  constructor(
    readonly kind: HmsErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }

  /** Safe for the voice assistant to act on (no internal details). */
  toToolMessage(): string {
    switch (this.kind) {
      case 'conflict':
        return 'That slot was just taken. Offer the caller other free slots.';
      case 'not_found':
        return 'The hospital system has no such record.';
      case 'invalid_request':
        return 'The request was not accepted by the hospital system; check the details with the caller.';
      default:
        return 'The hospital system is not reachable right now. Apologise and offer a staff member.';
    }
  }
}
