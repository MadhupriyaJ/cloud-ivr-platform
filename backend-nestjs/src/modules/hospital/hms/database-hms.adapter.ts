import type { Repository } from 'typeorm';
import type { HospitalService } from '../hospital.service';
import type { PatientEntity } from '../patient.entity';
import { HmsAdapter, HmsAppointment, HmsHealth, HmsReminderRow } from './hms.types';

const IDEMPOTENCY_TTL_MS = 10 * 60_000;

/**
 * The hospital database that ships with this platform (HospitalService), as
 * an HMS. Behaviour is exactly what the voice tools did before the adapter
 * layer existed, plus booking idempotency.
 *
 * Bound to one hospital (`domainId`): it only reads and writes that domain's
 * doctors, patients and appointments. Without a domain (health checks, old
 * single-hospital callers) it sees every hospital.
 */
export class DatabaseHmsAdapter implements HmsAdapter {
  readonly provider = 'database';
  private readonly bookings = new Map<string, { result: HmsAppointment; at: number }>();

  constructor(
    private readonly hospital: Pick<
      HospitalService,
      | 'listDoctors'
      | 'getDoctorSlots'
      | 'createPatient'
      | 'listUpcomingAppointmentsForPatient'
      | 'findConflictingAppointment'
      | 'createAppointment'
      | 'findPatientAppointmentByReference'
      | 'getAppointment'
      | 'cancelAppointment'
      | 'rescheduleAppointment'
      | 'getLabReports'
      | 'getBilling'
    >,
    private readonly patients: Pick<Repository<PatientEntity>, 'createQueryBuilder'> & Partial<Pick<Repository<PatientEntity>, 'findOne' | 'query'>>,
    readonly domainId: string | null = null,
  ) {}

  async findPatientByPhone(phone: string) {
    const last10 = String(phone || '').replace(/\D/g, '').slice(-10);
    if (last10.length < 10) return null;
    const patient = await this.ownPatients(
      this.patients.createQueryBuilder('patient').where('patient.PhoneNumber LIKE :suffix', { suffix: `%${last10}` }),
    )
      .orderBy('patient.CreatedAt', 'DESC')
      .getOne();
    return patient
      ? {
          patientId: patient.patientId,
          patientCode: patient.patientCode,
          fullName: patient.fullName,
          phoneNumber: patient.phoneNumber,
          dateOfBirth: patient.dateOfBirth ?? null,
        }
      : null;
  }

  async findPatientsByPhone(phone: string) {
    const last10 = String(phone || '').replace(/\D/g, '').slice(-10);
    if (last10.length < 10) return [];
    const rows = await this.ownPatients(
      this.patients.createQueryBuilder('patient').where('patient.PhoneNumber LIKE :suffix', { suffix: `%${last10}` }),
    )
      .orderBy('patient.CreatedAt', 'ASC')
      .getMany();
    return rows.map((patient) => ({
      patientId: patient.patientId,
      patientCode: patient.patientCode,
      fullName: patient.fullName,
      phoneNumber: patient.phoneNumber,
      dateOfBirth: patient.dateOfBirth ?? null,
    }));
  }

  async getPatient(patientId: string) {
    const patient = this.patients.findOne
      ? await this.patients.findOne({ where: this.domainId ? { patientId, domainId: this.domainId } : { patientId } })
      : null;
    return patient
      ? {
          patientId: patient.patientId,
          patientCode: patient.patientCode,
          fullName: patient.fullName,
          phoneNumber: patient.phoneNumber,
          dateOfBirth: patient.dateOfBirth ?? null,
        }
      : null;
  }

  async createPatient(input: Parameters<HmsAdapter['createPatient']>[0]) {
    const patient = await this.hospital.createPatient(input as any, this.domainId);
    return {
      patientId: patient.patientId,
      patientCode: patient.patientCode,
      fullName: patient.fullName,
      phoneNumber: patient.phoneNumber,
      dateOfBirth: patient.dateOfBirth ?? null,
    };
  }

  listDoctors() {
    return this.hospital.listDoctors(undefined, this.domainId);
  }

  getDoctorSlots(doctorId: string) {
    return this.hospital.getDoctorSlots(doctorId) as any;
  }

  listUpcomingAppointmentsForPatient(patientId: string) {
    return this.hospital.listUpcomingAppointmentsForPatient(patientId);
  }

  findConflictingAppointment(patientId: string, doctorId: string, date: string, time: string, excludeAppointmentId?: string) {
    return this.hospital.findConflictingAppointment(patientId, doctorId, date, time, excludeAppointmentId);
  }

  async createAppointment(input: Parameters<HmsAdapter['createAppointment']>[0]) {
    // The model sometimes calls book_appointment twice for one confirmation.
    this.pruneBookings();
    const previous = this.bookings.get(input.idempotencyKey);
    if (previous) return previous.result;
    const { idempotencyKey, ...payload } = input;
    const result = await this.hospital.createAppointment(payload as any, this.domainId);
    this.bookings.set(idempotencyKey, { result, at: Date.now() });
    return result;
  }

  async findPatientAppointmentByReference(patientId: string, reference: string) {
    return (await this.hospital.findPatientAppointmentByReference(patientId, reference)) as any;
  }

  getAppointment(appointmentId: string) {
    return this.hospital.getAppointment(appointmentId);
  }

  async cancelAppointment(appointmentId: string) {
    await this.hospital.cancelAppointment(appointmentId);
  }

  rescheduleAppointment(appointmentId: string, change: { appointmentDate: string; appointmentTime: string }) {
    return this.hospital.rescheduleAppointment(appointmentId, change as any);
  }

  getLabReports(patientCode: string) {
    return this.hospital.getLabReports(patientCode) as any;
  }

  getBilling(patientCode: string) {
    return this.hospital.getBilling(patientCode) as any;
  }

  async listAppointmentsForReminders(fromDate: string, toDate: string): Promise<HmsReminderRow[]> {
    if (!this.patients.query) return [];
    const rows: any[] = await this.patients.query(
      // Dates and times as text: raw queries return DATE/TIME as UTC Date objects.
      `SELECT a.AppointmentId, a.AppointmentCode, CONVERT(varchar(10), a.AppointmentDate, 23) AS AppointmentDate,
              CONVERT(varchar(5), a.AppointmentTime, 108) AS AppointmentTime, a.PatientId,
              p.FullName, p.PhoneNumber, p.SmsOptIn, p.VoiceReminderOptIn, d.DoctorName, dep.DepartmentName
         FROM dbo.Appointments a
         JOIN dbo.Patients p ON p.PatientId = a.PatientId
         JOIN dbo.Doctors d ON d.DoctorId = a.DoctorId
         LEFT JOIN dbo.Departments dep ON dep.DepartmentId = a.DepartmentId
        WHERE a.AppointmentDate BETWEEN @0 AND @1
          AND a.AppointmentStatus IN ('booked', 'rescheduled')
          ${this.domainId ? 'AND d.DomainId = @2' : ''}`,
      this.domainId ? [fromDate, toDate, this.domainId] : [fromDate, toDate],
    );
    return rows.map((row) => ({
      appointmentId: String(row.AppointmentId),
      appointmentCode: String(row.AppointmentCode),
      appointmentDate: String(row.AppointmentDate).slice(0, 10),
      appointmentTime: String(row.AppointmentTime).slice(0, 5),
      patientId: String(row.PatientId),
      patientName: String(row.FullName ?? ''),
      phoneNumber: String(row.PhoneNumber ?? ''),
      doctorName: String(row.DoctorName ?? ''),
      departmentName: String(row.DepartmentName ?? ''),
      smsOptIn: row.SmsOptIn === undefined || row.SmsOptIn === null ? true : Boolean(row.SmsOptIn),
      voiceOptIn: Boolean(row.VoiceReminderOptIn),
    }));
  }

  async health(): Promise<HmsHealth> {
    const started = Date.now();
    try {
      await this.hospital.listDoctors(undefined, this.domainId);
      return { provider: this.provider, ok: true, latencyMs: Date.now() - started };
    } catch (error) {
      return { provider: this.provider, ok: false, latencyMs: Date.now() - started, detail: String((error as Error)?.message || error).slice(0, 200) };
    }
  }

  /** Only this hospital's patients. */
  private ownPatients<Q extends { andWhere(condition: string, parameters?: Record<string, unknown>): Q }>(query: Q): Q {
    return this.domainId ? query.andWhere('patient.DomainId = :domainId', { domainId: this.domainId }) : query;
  }

  private pruneBookings(): void {
    const cutoff = Date.now() - IDEMPOTENCY_TTL_MS;
    for (const [key, value] of this.bookings) if (value.at < cutoff) this.bookings.delete(key);
  }
}
