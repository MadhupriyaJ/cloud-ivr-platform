import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { Brackets, DataSource, EntityManager, Repository, SelectQueryBuilder } from 'typeorm';
import { normalizeMobile, phoneLast10, sameDoctorName } from '../../common/phone';
import { randomUUID } from 'crypto';
import { DepartmentEntity } from './department.entity';
import { DoctorEntity } from './doctor.entity';
import { DoctorScheduleEntity } from './doctor-schedule.entity';
import { PatientEntity } from './patient.entity';
import { AppointmentEntity } from './appointment.entity';
import { BillingEntity } from './billing.entity';
import { LabReportEntity } from './lab-report.entity';
import { DomainEntity } from '../domains/domain.entity';
import { DomainIntentEntity } from '../domain-intents/domain-intent.entity';
import { DomainRuleEntity } from '../domain-rules/domain-rule.entity';
import { PromptTemplateEntity } from '../prompt-templates/prompt-template.entity';
import { ToolDefinitionEntity } from '../tool-definitions/tool-definition.entity';
import { CreatePatientDto } from './dto/create-patient.dto';
import { CreateAppointmentDto } from './dto/create-appointment.dto';
import { RescheduleAppointmentDto } from './dto/reschedule-appointment.dto';
import { HospitalIvrRequestDto } from './dto/hospital-ivr-request.dto';
import { BootstrapHospitalDto } from './dto/bootstrap-hospital.dto';
import { findBookingConflict } from './booking-rules';
import { nameWords, samePersonName } from './patient-names';

@Injectable()
export class HospitalService {
  private readonly logger = new Logger(HospitalService.name);

  constructor(
    @InjectRepository(DomainEntity)
    private readonly domainRepository: Repository<DomainEntity>,
    @InjectRepository(DomainIntentEntity)
    private readonly domainIntentRepository: Repository<DomainIntentEntity>,
    @InjectRepository(DomainRuleEntity)
    private readonly domainRuleRepository: Repository<DomainRuleEntity>,
    @InjectRepository(PromptTemplateEntity)
    private readonly promptTemplateRepository: Repository<PromptTemplateEntity>,
    @InjectRepository(ToolDefinitionEntity)
    private readonly toolDefinitionRepository: Repository<ToolDefinitionEntity>,
    @InjectRepository(DepartmentEntity)
    private readonly departmentRepository: Repository<DepartmentEntity>,
    @InjectRepository(DoctorEntity)
    private readonly doctorRepository: Repository<DoctorEntity>,
    @InjectRepository(DoctorScheduleEntity)
    private readonly scheduleRepository: Repository<DoctorScheduleEntity>,
    @InjectRepository(PatientEntity)
    private readonly patientRepository: Repository<PatientEntity>,
    @InjectRepository(AppointmentEntity)
    private readonly appointmentRepository: Repository<AppointmentEntity>,
    @InjectRepository(BillingEntity)
    private readonly billingRepository: Repository<BillingEntity>,
    @InjectRepository(LabReportEntity)
    private readonly labReportRepository: Repository<LabReportEntity>,
    @Optional() @InjectDataSource() private readonly dataSource?: DataSource,
  ) {}

  async bootstrap(payload: BootstrapHospitalDto): Promise<any> {
    const domainCode = payload.domainCode?.trim() || 'hospital';
    const displayName = payload.displayName?.trim() || 'Hospital IVR';
    const organizationName = payload.organizationName?.trim() || 'Meenakshi Mission Hospital';

    let domain = await this.domainRepository.findOne({
      where: { domainCode },
    });

    if (!domain) {
      domain = await this.domainRepository.save(
        this.domainRepository.create({
          domainCode,
          displayName,
          organizationName,
          industryType: 'healthcare',
          defaultLanguage: 'English',
          defaultVoice: 'alloy',
          welcomeMessage: `Welcome to ${organizationName}. Please tell me how I can help you today.`,
          fallbackMessage: 'I can help with appointments, billing, lab reports, and operator support.',
          escalationMessage: 'Connecting you to a hospital operator.',
          isActive: true,
        }),
      );
    }

    await this.seedHospitalMetadata(domain.domainId, organizationName);
    const departments = await this.seedDepartments(domain.domainId);
    const doctors = await this.seedDoctors(domain.domainId, departments);
    const schedules = await this.seedSchedules(doctors);

    return {
      seeded: true,
      domainId: domain.domainId,
      domainCode: domain.domainCode,
      departmentsCreated: departments.length,
      doctorsCreated: doctors.length,
      schedulesCreated: schedules.length,
    };
  }

  /*
   * Domains: every hospital is a domain with its own doctors (Doctors.DomainId)
   * and patients (Patients.DomainId); appointments belong to the doctor's
   * hospital. Methods take an optional `domainId`: given, only that hospital's
   * rows are read or written; left out (super admin views), all hospitals.
   */

  async listDepartments(domainId?: string | null): Promise<DepartmentEntity[]> {
    return this.departmentRepository.find({
      where: domainId ? { isActive: true, domainId } : { isActive: true },
      order: { departmentName: 'ASC' },
    });
  }

  async listDoctors(departmentId?: string, domainId?: string | null): Promise<any[]> {
    const query = this.doctorRepository
      .createQueryBuilder('doctor')
      .leftJoin(DepartmentEntity, 'department', 'department.DepartmentId = doctor.DepartmentId')
      .select([
        'doctor.doctorId AS doctorId',
        'doctor.doctorCode AS doctorCode',
        'doctor.doctorName AS doctorName',
        'doctor.specialization AS specialization',
        'doctor.availabilityStatus AS availabilityStatus',
        'doctor.consultationFee AS consultationFee',
        'department.departmentId AS departmentId',
        'department.departmentName AS departmentName',
      ])
      .where('doctor.IsActive = :isActive', { isActive: true });

    if (departmentId) {
      query.andWhere('doctor.DepartmentId = :departmentId', { departmentId });
    }
    if (domainId) {
      query.andWhere('doctor.DomainId = :domainId', { domainId });
    }

    return query.orderBy('doctor.DoctorName', 'ASC').getRawMany();
  }

  async listAvailableDoctors(departmentId?: string, date?: string, domainId?: string | null): Promise<any[]> {
    await this.ensureSchedulesForActiveDoctors(departmentId);

    const query = this.doctorRepository
      .createQueryBuilder('doctor')
      .innerJoin(DoctorScheduleEntity, 'schedule', 'schedule.DoctorId = doctor.DoctorId')
      .innerJoin(DepartmentEntity, 'department', 'department.DepartmentId = doctor.DepartmentId')
      .select([
        'doctor.doctorId AS doctorId',
        'doctor.doctorName AS doctorName',
        'doctor.specialization AS specialization',
        'doctor.availabilityStatus AS availabilityStatus',
        'department.departmentId AS departmentId',
        'department.departmentName AS departmentName',
        'schedule.scheduleId AS scheduleId',
        'schedule.scheduleDate AS scheduleDate',
        'schedule.startTime AS startTime',
        'schedule.endTime AS endTime',
        'schedule.availableSlots AS availableSlots',
      ])
      .where('doctor.IsActive = :isActive', { isActive: true })
      .andWhere('doctor.AvailabilityStatus = :availabilityStatus', { availabilityStatus: 'available' })
      .andWhere('schedule.AvailableSlots > 0');

    if (departmentId) {
      query.andWhere('doctor.DepartmentId = :departmentId', { departmentId });
    }

    if (date) {
      query.andWhere('schedule.ScheduleDate = :date', { date });
    }
    if (domainId) {
      query.andWhere('doctor.DomainId = :domainId', { domainId });
    }

    return query
      .orderBy('department.DepartmentName', 'ASC')
      .addOrderBy('doctor.DoctorName', 'ASC')
      .addOrderBy('schedule.ScheduleDate', 'ASC')
      .addOrderBy('schedule.StartTime', 'ASC')
      .getRawMany();
  }

  async getDoctorSlots(doctorId: string, date?: string): Promise<DoctorScheduleEntity[]> {
    await this.ensureSchedulesForDoctor(doctorId);

    const where = date ? { doctorId, scheduleDate: date } : { doctorId };
    return this.scheduleRepository.find({
      where,
      order: { scheduleDate: 'ASC', startTime: 'ASC' },
    });
  }

  async createPatient(payload: CreatePatientDto, domainId?: string | null): Promise<PatientEntity> {
    const sanitizedName = this.cleanPatientName(payload.fullName);
    // Every number is stored as +91XXXXXXXXXX: "9876543210", "+91 98765 43210"
    // and "09876543210" are the same mobile. A family may share one mobile, so
    // the existing record is reused only when the name is the same person;
    // another name on that mobile is a new patient (never a rename).
    const phone = normalizeMobile(payload.phoneNumber);
    if (!phone.ok) throw new BadRequestException(`Invalid mobile number: ${phone.reason}`);
    payload = { ...payload, phoneNumber: phone.e164 };
    const existing = await this.findHouseholdMember(phone.last10, sanitizedName, domainId);

    if (existing) {
      const nextPayload: Partial<CreatePatientDto> = {
        ...payload,
      };

      if (sanitizedName && this.shouldReplacePatientName(existing.fullName, sanitizedName)) {
        nextPayload.fullName = sanitizedName;
      } else {
        delete nextPayload.fullName;
      }

      const merged = this.patientRepository.merge(existing, nextPayload);
      return this.patientRepository.save(merged);
    }

    const entity = this.patientRepository.create({
      ...payload,
      fullName: sanitizedName || payload.fullName,
      patientCode: this.buildCode('PAT'),
      domainId: domainId ?? null,
    });

    return this.patientRepository.save(entity);
  }

  async lookupPatient(patientCode?: string, phoneNumber?: string, domainId?: string | null): Promise<PatientEntity | null> {
    if (!patientCode && !phoneNumber) {
      return null;
    }

    const last10 = phoneNumber ? phoneLast10(phoneNumber) : '';
    const query = this.patientRepository.createQueryBuilder('patient').where(
      new Brackets((match) => {
        if (patientCode) match.orWhere('patient.PatientCode = :patientCode', { patientCode });
        if (last10.length === 10) match.orWhere('patient.PhoneNumber LIKE :phoneSuffix', { phoneSuffix: `%${last10}` });
        if (!patientCode && last10.length !== 10) match.where('1 = 0');
      }),
    );
    inDomain(query, domainId);

    return query.orderBy('patient.CreatedAt', 'DESC').getOne();
  }

  /**
   * Active doctors that look like the same person listed twice ("Dr. Paul
   * Vincent" and "Dr. D. Paul Vincent"), with their upcoming appointments.
   */
  async findDuplicateDoctors(domainId?: string | null): Promise<Array<{ match: 'same' | 'compatible'; doctors: Array<{ doctorId: string; doctorName: string; departmentName: string; upcomingAppointments: number }> }>> {
    const doctors = await this.listDoctors(undefined, domainId);
    const counts: any[] = await this.appointmentRepository.query(
      "SELECT DoctorId, COUNT(*) AS n FROM Appointments WHERE AppointmentStatus IN ('booked', 'rescheduled') AND AppointmentDate >= CAST(GETDATE() AS date) GROUP BY DoctorId",
    );
    const upcoming = new Map(counts.map((row) => [String(row.DoctorId).toLowerCase(), Number(row.n)]));
    const groups: Array<{ match: 'same' | 'compatible'; doctors: any[] }> = [];
    const used = new Set<string>();
    for (const [index, doctor] of doctors.entries()) {
      if (used.has(doctor.doctorId)) continue;
      const twins = doctors.slice(index + 1).filter((other) => !used.has(other.doctorId) && sameDoctorName(doctor.doctorName, other.doctorName) !== 'different');
      if (!twins.length) continue;
      const members = [doctor, ...twins];
      members.forEach((member) => used.add(member.doctorId));
      groups.push({
        match: twins.every((other) => sameDoctorName(doctor.doctorName, other.doctorName) === 'same') ? 'same' : 'compatible',
        doctors: members.map((member) => ({
          doctorId: String(member.doctorId),
          doctorName: String(member.doctorName),
          departmentName: String(member.departmentName),
          upcomingAppointments: upcoming.get(String(member.doctorId).toLowerCase()) ?? 0,
        })),
      });
    }
    return groups;
  }

  /** Hide a duplicate (or returning) doctor from the IVR. Refuses while patients are booked with them. */
  async setDoctorActive(doctorId: string, isActive: boolean): Promise<{ doctorId: string; isActive: boolean }> {
    const doctor = await this.doctorRepository.findOne({ where: { doctorId } });
    if (!doctor) throw new NotFoundException('Doctor not found.');
    if (!isActive) {
      const [{ n }] = await this.appointmentRepository.query(
        "SELECT COUNT(*) AS n FROM Appointments WHERE DoctorId = @0 AND AppointmentStatus IN ('booked', 'rescheduled') AND AppointmentDate >= CAST(GETDATE() AS date)",
        [doctorId],
      );
      if (Number(n) > 0) {
        throw new ConflictException(`${doctor.doctorName} has ${n} upcoming appointment(s); move them to the other entry first.`);
      }
    }
    await this.doctorRepository.update({ doctorId }, { isActive });
    return { doctorId, isActive };
  }

  /** Newest patient whose number ends in these 10 digits (older rows use mixed formats). */
  async findPatientByLast10(last10: string, domainId?: string | null): Promise<PatientEntity | null> {
    if (!/^\d{10}$/.test(last10)) return null;
    const query = this.patientRepository.createQueryBuilder('patient').where('patient.PhoneNumber LIKE :suffix', { suffix: `%${last10}` });
    return inDomain(query, domainId).orderBy('patient.CreatedAt', 'DESC').getOne();
  }

  /**
   * The patient on this mobile with this name, if any. Without a usable name
   * (older callers), or when the only record has a placeholder name, the
   * newest record on the mobile is returned as before.
   */
  async findHouseholdMember(last10: string, name?: string | null, domainId?: string | null): Promise<PatientEntity | null> {
    if (!/^\d{10}$/.test(last10)) return null;
    const query = this.patientRepository.createQueryBuilder('patient').where('patient.PhoneNumber LIKE :suffix', { suffix: `%${last10}` });
    const household = await inDomain(query, domainId).orderBy('patient.CreatedAt', 'DESC').getMany();
    if (!household.length) return null;
    if (!nameWords(name).length) return household[0];
    const named = household.find((patient) => samePersonName(patient.fullName, name));
    if (named) return named;
    const placeholder = household.find((patient) => !nameWords(patient.fullName).length || this.isWeakPatientName(patient.fullName ?? ''));
    return placeholder ?? null;
  }

  /**
   * All patient ids that are this same person: the same mobile AND the same
   * name (duplicate rows from older data). Family members sharing the mobile
   * are different people and are not included.
   */
  private async samePersonPatientIds(patientId: string): Promise<string[]> {
    const patient = await this.patientRepository.findOne({ where: { patientId } });
    const last10 = phoneLast10(patient?.phoneNumber);
    if (!patient || last10.length !== 10) return [patientId];
    // Only within the patient's own hospital: the same mobile elsewhere is another hospital's patient.
    const query = this.patientRepository
      .createQueryBuilder('patient')
      .select('patient.PatientId', 'patientId')
      .addSelect('patient.FullName', 'fullName')
      .where('patient.PhoneNumber LIKE :suffix', { suffix: `%${last10}` });
    if (patient.domainId) query.andWhere('patient.DomainId = :domainId', { domainId: patient.domainId });
    else query.andWhere('patient.DomainId IS NULL');
    const rows = await query.getRawMany();
    const same = rows.filter((row: any) => samePersonName(row.fullName, patient.fullName));
    const ids = new Set([patientId, ...same.map((row: any) => String(row.patientId))].map((id) => id.toLowerCase()));
    return [...ids];
  }

  /** `domainId`: the hospital booking it; its patient and doctor must belong to it. */
  async createAppointment(payload: CreateAppointmentDto, domainId?: string | null): Promise<any> {
    const appointmentTime = this.normalizeTime(payload.appointmentTime);
    let patient = payload.patientId
      ? await this.patientRepository.findOne({ where: domainId ? { patientId: payload.patientId, domainId } : { patientId: payload.patientId } })
      : null;

    if (!patient && payload.patientCode) {
      patient = await this.lookupPatient(payload.patientCode, undefined, domainId);
    }
    if (!patient && payload.phoneNumber) {
      // Phone + name: the family member with that name on this mobile (a new
      // name on the mobile becomes a new patient below, not a rename).
      patient = await this.findHouseholdMember(phoneLast10(payload.phoneNumber), this.cleanPatientName(payload.patientName), domainId);
    }

    if (!patient) {
      if (!payload.patientName || !payload.phoneNumber) {
        throw new NotFoundException(
          'Patient not found. Provide patientId, patientCode, or patientName with phoneNumber.',
        );
      }

      patient = await this.createPatient(
        {
          fullName: payload.patientName,
          phoneNumber: payload.phoneNumber,
        },
        domainId,
      );
    } else if (payload.patientName) {
      // Only tidy up the name of the same person (or a placeholder like "hello");
      // never turn one family member into another.
      const sanitizedName = this.cleanPatientName(payload.patientName);
      const samePerson = samePersonName(patient.fullName, sanitizedName) || this.isWeakPatientName(patient.fullName ?? '');
      if (sanitizedName && samePerson && this.shouldReplacePatientName(patient.fullName, sanitizedName)) {
        patient.fullName = sanitizedName;
        patient = await this.patientRepository.save(patient);
      }
    }

    // One booking at a time per person (same mobile): without this, two
    // requests in the same second both passed the duplicate check and both
    // booked. sp_getapplock serialises across connections and instances.
    const lockKey = `booking:${phoneLast10(patient.phoneNumber) || patient.patientId}`;
    const book = (manager?: EntityManager) => this.bookLocked(patient!, payload, appointmentTime, manager, domainId);
    if (!this.dataSource) return book();
    return this.dataSource.transaction(async (manager) => {
      const [lock] = await manager.query(
        "DECLARE @result INT; EXEC @result = sp_getapplock @Resource = @0, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 10000; SELECT @result AS result;",
        [lockKey],
      );
      if (Number(lock?.result) < 0) throw new ConflictException('Another booking for this patient is in progress. Try again.');
      return book(manager);
    });
  }

  private async bookLocked(
    patient: PatientEntity,
    payload: CreateAppointmentDto,
    appointmentTime: string,
    manager?: EntityManager,
    domainId?: string | null,
  ): Promise<any> {
    const appointments = manager ? manager.getRepository(AppointmentEntity) : this.appointmentRepository;
    // Follow-up visits with the same doctor on another date are fine. Refused:
    // the same doctor twice on one day, and two doctors at the same date and time.
    const conflict = await this.findConflictingAppointment(
      patient.patientId,
      payload.doctorId,
      payload.appointmentDate,
      appointmentTime,
    );
    if (conflict) throw new ConflictException(conflictMessage(conflict));

    const doctor = await this.doctorRepository.findOne({ where: { doctorId: payload.doctorId } });
    // Another hospital's doctor does not exist for this hospital.
    if (!doctor || (domainId && !sameId(doctor.domainId, domainId))) {
      throw new NotFoundException(`Doctor '${payload.doctorId}' not found.`);
    }

    const schedule = await this.findScheduleByDoctorDateTime(
      payload.doctorId,
      payload.appointmentDate,
      appointmentTime,
    );

    // Reserve atomically: two callers racing for the last slot must not both win.
    if (!schedule || !(await this.reserveSlot(schedule.scheduleId, manager))) {
      throw new NotFoundException('No available slot found for the requested doctor, date, and time.');
    }

    const appointment = appointments.create({
      appointmentCode: this.buildCode('APT'),
      patientId: patient.patientId,
      doctorId: payload.doctorId,
      departmentId: payload.departmentId,
      appointmentDate: payload.appointmentDate,
      appointmentTime: timeColumnValue(appointmentTime),
      reasonForVisit: payload.reasonForVisit ?? null,
      appointmentStatus: 'booked',
      bookedChannel: 'ivr',
      conversationId: payload.conversationId ?? null,
    });

    let saved;
    try {
      saved = await appointments.save(appointment);
    } catch (error) {
      // Give the slot back if the appointment itself could not be stored
      // (inside a transaction the rollback does this).
      if (!manager) await this.releaseSlot(schedule.scheduleId);
      if (/UX_Appointments_ActiveSlot|duplicate key/i.test(String((error as Error)?.message))) {
        throw new ConflictException('This patient already has this appointment.');
      }
      throw error;
    }
    return this.getAppointmentDetails(saved.appointmentId, manager);
  }

  /** Take one slot if any is left. Returns false when the slot is full. */
  private async reserveSlot(scheduleId: string, manager?: EntityManager): Promise<boolean> {
    const result = await (manager ? manager.getRepository(DoctorScheduleEntity) : this.scheduleRepository)
      .createQueryBuilder()
      .update()
      .set({ availableSlots: () => 'AvailableSlots - 1' })
      .where('ScheduleId = :scheduleId AND AvailableSlots > 0', { scheduleId })
      .execute();
    return (result.affected ?? 0) > 0;
  }

  /** Return one slot, never beyond the schedule's capacity. */
  private async releaseSlot(scheduleId: string): Promise<void> {
    await this.scheduleRepository
      .createQueryBuilder()
      .update()
      .set({ availableSlots: () => 'AvailableSlots + 1' })
      .where('ScheduleId = :scheduleId AND AvailableSlots < MaxSlots', { scheduleId })
      .execute();
  }

  async verifyAppointment(patientCode?: string, phoneNumber?: string, domainId?: string | null): Promise<any | null> {
    const patient = await this.lookupPatient(patientCode, phoneNumber, domainId);
    if (!patient) {
      return null;
    }

    const appointment = await this.appointmentRepository.findOne({
      where: { patientId: patient.patientId },
      order: { appointmentDate: 'DESC', appointmentTime: 'DESC' },
    });

    if (!appointment) {
      return null;
    }

    return this.getAppointmentDetails(appointment.appointmentId);
  }

  async listAppointments(filters: {
    departmentId?: string;
    date?: string;
    status?: string;
    patientCode?: string;
    phoneNumber?: string;
    /** One hospital's appointments (by the doctor's hospital). */
    domainId?: string | null;
  }): Promise<any[]> {
    const query = this.appointmentRepository
      .createQueryBuilder('appointment')
      .innerJoin(PatientEntity, 'patient', 'patient.PatientId = appointment.PatientId')
      .innerJoin(DoctorEntity, 'doctor', 'doctor.DoctorId = appointment.DoctorId')
      .innerJoin(DepartmentEntity, 'department', 'department.DepartmentId = appointment.DepartmentId')
      .select([
        'appointment.appointmentId AS appointmentId',
        'appointment.appointmentCode AS appointmentCode',
        'appointment.appointmentDate AS appointmentDate',
        'appointment.appointmentTime AS appointmentTime',
        'appointment.appointmentStatus AS appointmentStatus',
        'appointment.reasonForVisit AS reasonForVisit',
        'appointment.bookedChannel AS bookedChannel',
        'patient.patientId AS patientId',
        'patient.patientCode AS patientCode',
        'patient.fullName AS patientName',
        'patient.phoneNumber AS phoneNumber',
        'doctor.doctorId AS doctorId',
        'doctor.doctorName AS doctorName',
        'department.departmentId AS departmentId',
        'department.departmentName AS departmentName',
      ]);

    if (filters.departmentId) {
      query.andWhere('appointment.DepartmentId = :departmentId', {
        departmentId: filters.departmentId,
      });
    }

    if (filters.date) {
      query.andWhere('appointment.AppointmentDate = :date', { date: filters.date });
    }

    if (filters.status) {
      query.andWhere('appointment.AppointmentStatus = :status', { status: filters.status });
    }

    if (filters.patientCode) {
      query.andWhere('patient.PatientCode = :patientCode', { patientCode: filters.patientCode });
    }

    if (filters.phoneNumber) {
      query.andWhere('patient.PhoneNumber LIKE :phoneSuffix', { phoneSuffix: `%${phoneLast10(filters.phoneNumber)}` });
    }

    if (filters.domainId) {
      query.andWhere('doctor.DomainId = :domainId', { domainId: filters.domainId });
    }

    return query
      .orderBy('appointment.AppointmentDate', 'DESC')
      .addOrderBy('appointment.AppointmentTime', 'DESC')
      .getRawMany();
  }

  async rescheduleAppointment(appointmentId: string, payload: RescheduleAppointmentDto): Promise<any> {
    const appointmentTime = this.normalizeTime(payload.appointmentTime);
    const appointment = await this.appointmentRepository.findOne({ where: { appointmentId } });
    if (!appointment) {
      throw new NotFoundException(`Appointment '${appointmentId}' not found.`);
    }
    if (appointment.appointmentStatus === 'cancelled') {
      throw new ConflictException('A cancelled appointment cannot be rescheduled; book a new one.');
    }

    const nextSchedule = await this.findScheduleByDoctorDateTime(
      appointment.doctorId,
      payload.appointmentDate,
      appointmentTime,
    );
    const previousSchedule = await this.findScheduleByDoctorDateTime(
      appointment.doctorId,
      appointment.appointmentDate,
      appointment.appointmentTime,
    );

    // Same slot: the patient already holds it, so there is nothing to move.
    if (nextSchedule && previousSchedule && nextSchedule.scheduleId === previousSchedule.scheduleId) {
      return this.getAppointmentDetails(appointmentId);
    }

    // Moving onto a day that already has this doctor, or onto a time already
    // taken by another of the patient's appointments, would create a duplicate.
    const conflict = await this.findConflictingAppointment(
      appointment.patientId,
      appointment.doctorId,
      payload.appointmentDate,
      appointmentTime,
      appointment.appointmentId,
    );
    if (conflict) throw new ConflictException(conflictMessage(conflict));

    if (!nextSchedule || !(await this.reserveSlot(nextSchedule.scheduleId))) {
      throw new NotFoundException('Requested reschedule slot is unavailable.');
    }
    if (previousSchedule) {
      await this.releaseSlot(previousSchedule.scheduleId);
    }

    appointment.appointmentDate = payload.appointmentDate;
    appointment.appointmentTime = timeColumnValue(appointmentTime);
    appointment.appointmentStatus = 'rescheduled';

    await this.appointmentRepository.save(appointment);
    return this.getAppointmentDetails(appointmentId);
  }

  async cancelAppointment(appointmentId: string): Promise<any> {
    const appointment = await this.appointmentRepository.findOne({ where: { appointmentId } });
    if (!appointment) {
      throw new NotFoundException(`Appointment '${appointmentId}' not found.`);
    }
    // Idempotent: cancelling twice must not release the slot twice.
    if (appointment.appointmentStatus === 'cancelled') {
      return this.getAppointmentDetails(appointmentId);
    }

    const schedule = await this.findScheduleByDoctorDateTime(
      appointment.doctorId,
      appointment.appointmentDate,
      appointment.appointmentTime,
    );

    if (schedule) {
      await this.releaseSlot(schedule.scheduleId);
    }

    appointment.appointmentStatus = 'cancelled';
    await this.appointmentRepository.save(appointment);
    return this.getAppointmentDetails(appointmentId);
  }

  async getBilling(patientCode?: string, phoneNumber?: string, domainId?: string | null): Promise<BillingEntity[]> {
    const patient = await this.lookupPatient(patientCode, phoneNumber, domainId);
    if (!patient) {
      return [];
    }

    return this.billingRepository.find({
      where: { patientId: patient.patientId },
      order: { createdAt: 'DESC' },
    });
  }

  async getLabReports(patientCode?: string, phoneNumber?: string, domainId?: string | null): Promise<LabReportEntity[]> {
    const patient = await this.lookupPatient(patientCode, phoneNumber, domainId);
    if (!patient) {
      return [];
    }

    return this.labReportRepository.find({
      where: { patientId: patient.patientId },
      order: { createdAt: 'DESC' },
    });
  }

  async runIvrStep(payload: HospitalIvrRequestDto): Promise<any> {
    const step = (payload.step ?? 'entry').toLowerCase();
    const utterance = (payload.utterance ?? '').trim();
    const nextIntent = this.resolveIntent(payload.intent, utterance);
    const appointmentDate = this.resolveDate(payload.appointmentDate, utterance);
    const appointmentTime = this.resolveTime(payload.appointmentTime, utterance);
    const patientCode = payload.patientCode ?? this.extractPatientCode(utterance);
    const phoneNumber = payload.phoneNumber ?? this.extractPhoneNumber(utterance);
    const patientName =
      payload.patientName ??
      (step === 'book-capture-patient' ? this.extractPatientName(utterance) : undefined);
    const reasonForVisit = payload.reasonForVisit ?? (step === 'book-capture-reason' ? utterance : undefined);
    const unsupportedCount = payload.unsupportedCount ?? 0;

    if (step === 'entry' || step === 'choose-service') {
      if (this.isDoctorDirectoryRequest(utterance)) {
        const departmentId = await this.matchDepartmentId(utterance);
        const doctors = await this.listDoctors(departmentId);
        const directoryPrompt = this.buildDoctorDirectorySummary(doctors);

        return {
          nextStep: 'choose-service',
          prompt: directoryPrompt,
          doctors,
          state: {
            intent: null,
            unsupportedCount: 0,
          },
        };
      }

      if (!nextIntent) {
        const nextUnsupportedCount = utterance ? unsupportedCount + 1 : unsupportedCount;
        return {
          nextStep: 'choose-service',
          prompt: await this.composeHospitalReply({
            goal: 'Guide the caller back to the supported hospital IVR services.',
            fallback: this.buildUnsupportedPrompt(utterance, nextUnsupportedCount),
            utterance,
            currentState: { step, unsupportedCount: nextUnsupportedCount },
          }),
          state: {
            intent: null,
            unsupportedCount: nextUnsupportedCount,
          },
        };
      }

      if (nextIntent === 'book-appointment') {
        const departments = await this.listDepartments();
        return {
          nextStep: 'book-choose-department',
          prompt: await this.composeHospitalReply({
            goal: 'Ask the caller which department they want for appointment booking.',
            fallback:
              'Please tell me the department name. For example cardiology, neurology, orthopedics, or pediatrics.',
            utterance,
            currentState: { step, intent: nextIntent },
            options: { departments: departments.map((item) => item.departmentName) },
          }),
          state: {
            intent: nextIntent,
            appointmentDate,
            appointmentTime,
            patientCode,
            phoneNumber,
            patientName,
            unsupportedCount: 0,
          },
          departments,
        };
      }

      return {
        nextStep: 'capture-patient-reference',
        prompt: await this.composeHospitalReply({
          goal: `Ask for the patient reference needed to continue the ${nextIntent} request.`,
          fallback: 'Please tell me your patient ID or phone number.',
          utterance,
          currentState: { step, intent: nextIntent },
        }),
        state: { intent: nextIntent, patientCode, phoneNumber, unsupportedCount: 0 },
      };
    }

    if (step === 'capture-patient-reference') {
      if (!patientCode && !phoneNumber) {
        return {
          nextStep: 'capture-patient-reference',
          prompt: await this.composeHospitalReply({
            goal: 'Explain that patient ID or phone number is required before continuing.',
            fallback: 'I need your patient ID or phone number to continue.',
            utterance,
            currentState: { step, intent: nextIntent },
          }),
          state: { intent: nextIntent, unsupportedCount: 0 },
        };
      }

      if (nextIntent === 'verify-appointment') {
        const appointment = await this.verifyAppointment(patientCode, phoneNumber);
        const verifyPrompt = appointment
          ? `You already have an appointment booked. ${this.buildExistingAppointmentSummary(appointment)}`
          : 'No appointment found for this patient reference.';
        return {
          nextStep: appointment ? 'done' : 'not-found',
          prompt: verifyPrompt,
          appointment,
          state: { intent: nextIntent, patientCode, phoneNumber, unsupportedCount: 0 },
        };
      }

      if (nextIntent === 'billing') {
        const rows = await this.getBilling(patientCode, phoneNumber);
        return {
          nextStep: 'done',
          prompt: await this.composeHospitalReply({
            goal: rows.length
              ? 'Read a short billing summary based on the latest billing records.'
              : 'Explain politely that no billing records were found.',
            fallback: rows.length
              ? `I found ${rows.length} billing record${rows.length > 1 ? 's' : ''}. The latest invoice status is ${rows[0].billingStatus}.`
              : 'No billing records were found for this patient reference.',
            utterance,
            currentState: { step, intent: nextIntent, patientCode, phoneNumber },
            options: { billing: rows },
          }),
          billing: rows,
          state: { intent: nextIntent, patientCode, phoneNumber, unsupportedCount: 0 },
        };
      }

      if (nextIntent === 'cancel') {
        const appointment = await this.verifyAppointment(patientCode, phoneNumber);
        if (!appointment) {
          return {
            nextStep: 'not-found',
            prompt: await this.composeHospitalReply({
              goal: 'Explain politely that there was no appointment to cancel.',
              fallback: 'No appointment found for this patient reference, so nothing was cancelled.',
              utterance,
              currentState: { step, intent: nextIntent, patientCode, phoneNumber },
            }),
            state: { intent: nextIntent, patientCode, phoneNumber, unsupportedCount: 0 },
          };
        }

        const cancelled = await this.cancelAppointment(appointment.appointmentId);
        return {
          nextStep: 'done',
          prompt: this.buildCancelledAppointmentSummary(cancelled),
          appointment: cancelled,
          state: { intent: nextIntent, patientCode, phoneNumber, unsupportedCount: 0 },
        };
      }

      if (nextIntent === 'lab-report') {
        const rows = await this.getLabReports(patientCode, phoneNumber);
        return {
          nextStep: 'done',
          prompt: await this.composeHospitalReply({
            goal: rows.length
              ? 'Read a short lab report summary based on the latest lab records.'
              : 'Explain politely that no lab reports were found.',
            fallback: rows.length
              ? `I found ${rows.length} lab report${rows.length > 1 ? 's' : ''}. The latest report status is ${rows[0].reportStatus}.`
              : 'No lab reports were found for this patient reference.',
            utterance,
            currentState: { step, intent: nextIntent, patientCode, phoneNumber },
            options: { labReports: rows },
          }),
          labReports: rows,
          state: { intent: nextIntent, patientCode, phoneNumber, unsupportedCount: 0 },
        };
      }
    }

    if (step === 'book-choose-department') {
      const departmentId = payload.departmentId ?? (await this.matchDepartmentId(utterance));
      const departments = await this.listDepartments();
      if (!departmentId) {
        return {
          nextStep: 'book-choose-department',
          prompt: await this.composeHospitalReply({
            goal: 'Explain that the selected department was invalid and ask the caller to choose from the available departments.',
            fallback: 'Please choose a valid department such as cardiology, neurology, orthopedics, or pediatrics.',
            utterance,
            currentState: { step, intent: 'book-appointment' },
            options: { departments: departments.map((item) => item.departmentName) },
          }),
          departments,
          state: {
            intent: 'book-appointment',
            appointmentDate,
            appointmentTime,
            patientCode,
            phoneNumber,
            patientName,
            unsupportedCount: 0,
          },
        };
      }

      const doctors = await this.listAvailableDoctors(departmentId, appointmentDate || this.currentLocalDate());
      return {
        nextStep: 'book-choose-doctor',
        prompt: await this.composeHospitalReply({
          goal: doctors.length
            ? 'Tell the caller the available doctors and ask them to choose one.'
            : 'Explain that no doctors are available for the chosen department and date.',
          fallback: doctors.length
            ? 'Please choose a doctor from the available list.'
            : 'No doctors are available in that department for the selected date.',
          utterance,
          currentState: { step, intent: 'book-appointment', departmentId },
          options: { doctors: doctors.map((item) => item.doctorName) },
        }),
        doctors,
        state: {
          intent: 'book-appointment',
          departmentId,
          appointmentDate: appointmentDate || this.currentLocalDate(),
          appointmentTime,
          patientCode,
          phoneNumber,
          patientName,
          unsupportedCount: 0,
        },
      };
    }

    if (step === 'book-choose-doctor') {
      if (payload.departmentId && this.isDoctorListRequest(utterance)) {
        const doctors = await this.listAvailableDoctors(
          payload.departmentId,
          appointmentDate || this.currentLocalDate(),
        );
        const doctorNames = doctors.map((item) => item.doctorName).join(', ');

        return {
          nextStep: 'book-choose-doctor',
          prompt: await this.composeHospitalReply({
            goal: doctors.length
              ? 'Read the available doctor names and ask the caller to choose one.'
              : 'Explain that no doctors are available for the chosen department and date.',
            fallback: doctors.length
              ? `Available doctors are ${doctorNames}. Please choose one doctor name.`
              : 'No doctors are available in this department for the selected date.',
            utterance,
            currentState: { step, intent: 'book-appointment', departmentId: payload.departmentId },
            options: { doctors: doctors.map((item) => item.doctorName) },
          }),
          doctors,
          state: {
            intent: 'book-appointment',
            departmentId: payload.departmentId,
            appointmentDate: appointmentDate || this.currentLocalDate(),
            appointmentTime,
            patientCode,
            phoneNumber,
            patientName,
            unsupportedCount: 0,
          },
        };
      }

      const doctorId =
        payload.doctorId ??
        (payload.departmentId
          ? await this.matchDoctorId(payload.departmentId, utterance, appointmentDate || this.currentLocalDate())
          : undefined);

      if (!doctorId || !payload.departmentId) {
        const doctors = payload.departmentId
          ? await this.listAvailableDoctors(payload.departmentId, appointmentDate || this.currentLocalDate())
          : [];
        return {
          nextStep: 'book-choose-doctor',
          prompt: await this.composeHospitalReply({
            goal: 'Explain that the selected doctor was invalid and ask the caller to choose from the available doctors.',
            fallback: 'Please choose a valid doctor.',
            utterance,
            currentState: { step, intent: 'book-appointment', departmentId: payload.departmentId },
            options: { doctors: doctors.map((item) => item.doctorName) },
          }),
          doctors,
          state: {
            intent: 'book-appointment',
            departmentId: payload.departmentId,
            appointmentDate: appointmentDate || this.currentLocalDate(),
            appointmentTime,
            patientCode,
            phoneNumber,
            patientName,
            unsupportedCount: 0,
          },
        };
      }

      const slots = await this.getDoctorSlots(doctorId, appointmentDate || this.currentLocalDate());
      const openSlots = slots.filter((item) => item.availableSlots > 0);
      return {
        nextStep: 'book-choose-slot',
        prompt: await this.composeHospitalReply({
          goal: openSlots.length
            ? 'Tell the caller the available slot times and ask them to choose one.'
            : 'Explain that no open slots are available for the selected doctor and date.',
          fallback: openSlots.length
            ? 'Please tell me the preferred slot. For example 09:00 or 10:00.'
            : 'No open slots are available for that doctor on the selected date.',
          utterance,
          currentState: { step, intent: 'book-appointment', doctorId },
          options: { slots: openSlots.map((item) => item.startTime) },
        }),
        slots: openSlots,
        state: {
          intent: 'book-appointment',
          departmentId: payload.departmentId,
          doctorId,
            appointmentDate: appointmentDate || this.currentLocalDate(),
            appointmentTime,
            patientCode,
            phoneNumber,
            patientName,
            unsupportedCount: 0,
          },
        };
      }

    if (step === 'book-choose-slot') {
      if (!payload.doctorId || !payload.departmentId) {
        const departments = await this.listDepartments();
        return {
          nextStep: 'book-choose-department',
          prompt: await this.composeHospitalReply({
            goal: 'Explain that booking context was lost and ask the caller to start again from department selection.',
            fallback: 'Let us start again. Please choose the department first.',
            utterance,
            currentState: { step, intent: 'book-appointment' },
            options: { departments: departments.map((item) => item.departmentName) },
          }),
          departments,
          state: { intent: 'book-appointment' },
        };
      }

      if (!appointmentTime) {
        const openSlots = (await this.getDoctorSlots(payload.doctorId, appointmentDate || this.currentLocalDate())).filter(
          (item) => item.availableSlots > 0,
        );
        return {
          nextStep: 'book-choose-slot',
          prompt: await this.composeHospitalReply({
            goal: 'Ask the caller to clearly choose one available time slot.',
            fallback: 'Please tell me the slot time clearly. For example 09:00, 10:00, or 16:00.',
            utterance,
            currentState: { step, intent: 'book-appointment', doctorId: payload.doctorId },
            options: { slots: openSlots.map((item) => item.startTime) },
          }),
          slots: openSlots,
          state: {
            intent: 'book-appointment',
            departmentId: payload.departmentId,
            doctorId: payload.doctorId,
            appointmentDate: appointmentDate || this.currentLocalDate(),
            patientCode,
            phoneNumber,
            patientName,
            unsupportedCount: 0,
          },
        };
      }

      return {
        nextStep: 'book-capture-patient',
        prompt: await this.composeHospitalReply({
          goal: 'Ask for patient ID or phone number, and mention that new patients should also provide their name.',
          fallback: 'Please tell me the patient ID or phone number. If this is a new patient, also share the patient name.',
          utterance,
          currentState: { step, intent: 'book-appointment' },
        }),
        state: {
          intent: 'book-appointment',
          departmentId: payload.departmentId,
          doctorId: payload.doctorId,
          appointmentDate: appointmentDate || this.currentLocalDate(),
          appointmentTime,
          patientCode,
          phoneNumber,
          patientName,
          unsupportedCount: 0,
        },
      };
    }

    if (step === 'book-capture-patient') {
      const existingPatient = !patientCode && phoneNumber ? await this.lookupPatient(undefined, phoneNumber) : null;
      const needsNewPatientName = !patientCode && !existingPatient && !patientName;

      if ((!patientCode && !phoneNumber) || needsNewPatientName) {
        return {
          nextStep: 'book-capture-patient',
          prompt: await this.composeHospitalReply({
            goal: 'Explain that patient ID or phone number is required, and new patients must also share their name.',
            fallback: 'Please share patient ID or phone number. For new patients, also tell the patient name.',
            utterance,
            currentState: { step, intent: 'book-appointment' },
          }),
          state: {
            intent: 'book-appointment',
            departmentId: payload.departmentId,
            doctorId: payload.doctorId,
            appointmentDate,
            appointmentTime,
            patientCode,
            phoneNumber,
            patientName,
            unsupportedCount: 0,
          },
        };
      }

      return {
        nextStep: 'book-capture-reason',
        prompt: await this.composeHospitalReply({
          goal: 'Ask the caller for the reason for visit in one short sentence.',
          fallback: 'Please tell me the reason for visit.',
          utterance,
          currentState: { step, intent: 'book-appointment' },
        }),
        state: {
          intent: 'book-appointment',
          departmentId: payload.departmentId,
          doctorId: payload.doctorId,
          appointmentDate,
          appointmentTime,
          patientCode,
          phoneNumber,
          patientName,
          unsupportedCount: 0,
        },
      };
    }

    if (step === 'book-capture-reason') {
      if (!payload.departmentId || !payload.doctorId || !appointmentDate || !appointmentTime) {
        const departments = await this.listDepartments();
        return {
          nextStep: 'book-choose-department',
          prompt: await this.composeHospitalReply({
            goal: 'Explain that the booking details are incomplete and ask the caller to restart from department selection.',
            fallback: 'Booking details are incomplete. Please start with the department.',
            utterance,
            currentState: { step, intent: 'book-appointment' },
            options: { departments: departments.map((item) => item.departmentName) },
          }),
          departments,
          state: { intent: 'book-appointment' },
        };
      }

      if (this.isLikelyPatientNameUtterance(utterance, patientName)) {
        return {
          nextStep: 'book-capture-reason',
          prompt: 'Please tell me only the reason for visit, for example fever, chest pain, follow up, or general checkup.',
          state: {
            intent: 'book-appointment',
            departmentId: payload.departmentId,
            doctorId: payload.doctorId,
            appointmentDate,
            appointmentTime,
            patientCode,
            phoneNumber,
            patientName,
            unsupportedCount: 0,
          },
        };
      }

      const confirmedReason = reasonForVisit || 'General consultation';
      const existingPatient = patientCode || phoneNumber
        ? await this.lookupPatient(patientCode, phoneNumber)
        : null;

      if (existingPatient) {
        if (patientName && this.shouldReplacePatientName(existingPatient.fullName, patientName)) {
          existingPatient.fullName = patientName;
          await this.patientRepository.save(existingPatient);
        }

        const existingAppointment = await this.findActiveAppointmentForPatient(existingPatient.patientId);
        if (existingAppointment) {
          const correctedAppointment = patientName
            ? { ...existingAppointment, patientName }
            : existingAppointment;
          const existingSummary = this.buildExistingAppointmentSummary(correctedAppointment);
          return {
            nextStep: 'done',
            prompt: `You already have an appointment booked. ${existingSummary}`,
            appointment: correctedAppointment,
            state: {
              intent: 'book-appointment',
              departmentId: payload.departmentId,
              doctorId: payload.doctorId,
              appointmentDate,
              appointmentTime,
              patientCode: correctedAppointment.patientCode,
              phoneNumber: correctedAppointment.phoneNumber,
              patientName: correctedAppointment.patientName,
              reasonForVisit: correctedAppointment.reasonForVisit || confirmedReason,
              unsupportedCount: 0,
            },
          };
        }
      }

      const appointment = await this.createAppointment({
        patientCode,
        phoneNumber,
        patientName,
        doctorId: payload.doctorId,
        departmentId: payload.departmentId,
        appointmentDate,
        appointmentTime,
        reasonForVisit: confirmedReason,
      });

      const confirmationText = this.buildAppointmentConfirmation(appointment);

      return {
        nextStep: 'done',
        prompt: confirmationText,
        appointment,
        state: {
          intent: 'book-appointment',
          departmentId: payload.departmentId,
          doctorId: payload.doctorId,
          appointmentDate,
          appointmentTime,
          patientCode: appointment.patientCode,
          phoneNumber: appointment.phoneNumber,
          patientName: appointment.patientName,
          reasonForVisit: confirmedReason,
          unsupportedCount: 0,
        },
      };
    }

    return {
      nextStep: 'choose-service',
      prompt: await this.composeHospitalReply({
        goal: 'Bring the caller back to the supported hospital IVR services.',
        fallback: 'Please say booking, verify appointment, billing, lab report, or cancel appointment.',
        utterance,
        currentState: { step, intent: nextIntent },
      }),
      state: { intent: nextIntent, patientCode, phoneNumber, patientName, appointmentDate, appointmentTime, unsupportedCount: 0 },
    };
  }

  private async getAppointmentDetails(appointmentId: string, manager?: EntityManager): Promise<any> {
    // Inside a booking transaction the new row is only visible on that connection.
    const result = await (manager ? manager.getRepository(AppointmentEntity) : this.appointmentRepository)
      .createQueryBuilder('appointment')
      .innerJoin(PatientEntity, 'patient', 'patient.PatientId = appointment.PatientId')
      .innerJoin(DoctorEntity, 'doctor', 'doctor.DoctorId = appointment.DoctorId')
      .innerJoin(DepartmentEntity, 'department', 'department.DepartmentId = appointment.DepartmentId')
      .select([
        'appointment.appointmentId AS appointmentId',
        'appointment.appointmentCode AS appointmentCode',
        'appointment.appointmentDate AS appointmentDate',
        'appointment.appointmentTime AS appointmentTime',
        'appointment.appointmentStatus AS appointmentStatus',
        'appointment.reasonForVisit AS reasonForVisit',
        'appointment.bookedChannel AS bookedChannel',
        'patient.patientId AS patientId',
        'patient.patientCode AS patientCode',
        'patient.fullName AS patientName',
        'patient.phoneNumber AS phoneNumber',
        'doctor.doctorId AS doctorId',
        'doctor.doctorName AS doctorName',
        'department.departmentId AS departmentId',
        'department.departmentName AS departmentName',
      ])
      .where('appointment.AppointmentId = :appointmentId', { appointmentId })
      .getRawOne();

    if (!result) {
      throw new NotFoundException(`Appointment '${appointmentId}' not found.`);
    }

    return result;
  }

  private buildCode(prefix: string): string {
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
    const suffix = randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase();
    return `${prefix}-${stamp}-${suffix}`;
  }

  private resolveIntent(currentIntent?: string, utterance?: string): string | undefined {
    const text = (utterance ?? '').toLowerCase();
    if (!text) {
      return currentIntent?.trim() ? currentIntent.trim().toLowerCase() : undefined;
    }
    if (
      text.includes('cancel') ||
      text.includes('stop appointment') ||
      text.includes('remove appointment') ||
      text.includes('rathu') ||
      text.includes('cancel pannu')
    ) {
      return 'cancel';
    }
    if (text.includes('bill')) return 'billing';
    if (text.includes('lab') || text.includes('report')) return 'lab-report';
    if (
      text.includes('verify') ||
      text.includes('already booked') ||
      text.includes('existing appointment') ||
      text.includes('check appointment') ||
      text.includes('iruka')
    ) {
      return 'verify-appointment';
    }
    if (
      text.includes('book') ||
      text.includes('appointment') ||
      text.includes('reserve') ||
      text.includes('booking pannu')
    ) {
      return 'book-appointment';
    }
    return currentIntent?.trim() ? currentIntent.trim().toLowerCase() : undefined;
  }

  private isDoctorListRequest(utterance?: string): boolean {
    const text = (utterance ?? '').toLowerCase();
    if (!text) return false;

    return (
      (text.includes('doctor') && text.includes('available')) ||
      text.includes('doctor list') ||
      text.includes('available doctor') ||
      text.includes('which doctor') ||
      text.includes('who is available') ||
      text.includes('doctor peru') ||
      text.includes('doctor name') ||
      text.includes('yaaru available')
    );
  }

  private isDoctorDirectoryRequest(utterance?: string): boolean {
    const text = (utterance ?? '').toLowerCase();
    if (!text) return false;

    return (
      (text.includes('doctor') && text.includes('department')) ||
      (text.includes('department') && text.includes('available')) ||
      (text.includes('which doctor') && text.includes('department')) ||
      text.includes('doctor list') ||
      text.includes('doctors list') ||
      text.includes('entha department') ||
      text.includes('endha department') ||
      text.includes('yaaru irukanga') ||
      text.includes('yaar irukanga') ||
      text.includes('doctor peru') ||
      text.includes('doctors irukanga')
    );
  }

  private buildUnsupportedPrompt(utterance?: string, unsupportedCount = 0): string {
    const text = (utterance ?? '').trim().toLowerCase();

    if (!text) {
      return 'Welcome to hospital services. Say booking, verify appointment, doctor directory, billing, lab report, or cancel appointment.';
    }

    if (text.includes('hello') || text.includes('hi') || text.includes('vanakkam')) {
      return 'Hello. I can help you with appointment booking, appointment verification, doctor directory, billing details, lab reports, or cancellation.';
    }

    if (text.includes('doctor available') || text.includes('available doctor')) {
      return 'I can tell you the doctor directory or help you book an appointment. Say doctor directory, or say booking appointment to continue.';
    }

    if (text.includes('emergency') || text.includes('ambulance')) {
      return 'For emergency support, please contact the hospital emergency desk immediately. I can still help you with booking, verification, billing, lab reports, or cancellation.';
    }

    if (unsupportedCount >= 2) {
      return 'I may not support that request directly right now. I can still help with booking, appointment verification, doctor directory, billing details, lab reports, or cancellation. If you need something else, please connect with a hospital operator.';
    }

    return 'I understood your question, but this IVR currently handles booking, appointment verification, doctor directory, billing details, lab reports, and cancellation. Please tell me which of these you need.';
  }

  private async composeHospitalReply(input: {
    goal: string;
    fallback: string;
    utterance?: string;
    currentState?: Record<string, unknown>;
    options?: Record<string, unknown>;
  }): Promise<string> {
    const endpoint = (process.env.AZURE_OPENAI_ENDPOINT || '').trim().replace(/\/+$/, '');
    // Chat-completions model only. AZURE_OPENAI_DEPLOYMENT is the realtime
    // (speech-to-speech) model, which cannot serve chat completions, so it is
    // deliberately not used as a fallback here.
    const deployment = (process.env.AZURE_OPENAI_ORCHESTRATION_DEPLOYMENT || '').trim();
    const apiKey = (process.env.AZURE_OPENAI_API_KEY || '').trim();
    const apiVersion = (
      process.env.AZURE_OPENAI_ORCHESTRATION_API_VERSION ||
      process.env.AZURE_OPENAI_API_VERSION ||
      '2024-10-01-preview'
    ).trim();

    if (!endpoint || !deployment || !apiKey) {
      this.logger.warn('Hospital AI reply fallback used because Azure OpenAI orchestration config is incomplete.');
      return input.fallback;
    }

    try {
      const systemPrompt = await this.getHospitalAiSystemPrompt();
      const response = await fetch(
        `${endpoint}/openai/deployments/${deployment}/chat/completions?api-version=${apiVersion}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'api-key': apiKey,
          },
          body: JSON.stringify({
            messages: [
              {
                role: 'system',
                content: systemPrompt,
              },
              {
                role: 'user',
                content: JSON.stringify({
                  task: input.goal,
                  callerUtterance: input.utterance || '',
                  currentState: input.currentState || {},
                  options: input.options || {},
                  fallback: input.fallback,
                }),
              },
            ],
            temperature: 0.2,
            max_tokens: 120,
          }),
        },
      );

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.warn(
          `Hospital AI reply fallback used because Azure OpenAI returned ${response.status}: ${errorText.slice(0, 300)}`,
        );
        return input.fallback;
      }

      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = payload.choices?.[0]?.message?.content?.trim();
      return content || input.fallback;
    } catch (error) {
      this.logger.warn(
        `Hospital AI reply fallback used because Azure OpenAI request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return input.fallback;
    }
  }

  private async getHospitalAiSystemPrompt(): Promise<string> {
    const domain = await this.domainRepository.findOne({ where: { domainCode: 'hospital' } });
    const activeSystemPrompt = domain
      ? await this.promptTemplateRepository.findOne({
          where: {
            domainId: domain.domainId,
            promptType: 'system',
            isActive: true,
          },
        })
      : null;

    return (
      activeSystemPrompt?.templateText?.trim() ||
      'You are a hospital IVR voice assistant. Reply naturally, clearly, and briefly. Ask only one question at a time. Never invent doctors, slots, billing data, lab data, or patient details. Use only the provided context and options.'
    );
  }

  private extractPatientCode(text?: string): string | undefined {
    const match = (text ?? '').match(/PAT[-\w]+/i);
    return match?.[0];
  }

  private extractPhoneNumber(text?: string): string | undefined {
    const digits = (text ?? '').replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : undefined;
  }

  private extractPatientName(text?: string): string | undefined {
    const value = (text ?? '').trim();
    if (!value) return undefined;

    const lowerValue = value.toLowerCase();
    if (
      lowerValue.includes('cardio') ||
      lowerValue.includes('neurology') ||
      lowerValue.includes('ortho') ||
      lowerValue.includes('pediatrics')
    ) {
      return undefined;
    }

    const explicitPatterns = [
      /(?:patient name is|my name is|name is|this is|i am|i'm)\s+([a-z][a-z\s.'-]{1,80})/i,
      /(?:new patient(?: name)?|patient)\s+([a-z][a-z\s.'-]{1,80})/i,
    ];

    for (const pattern of explicitPatterns) {
      const match = value.match(pattern);
      const extracted = this.cleanPatientName(match?.[1]);
      if (extracted) {
        return extracted;
      }
    }

    return this.cleanPatientName(value);
  }

  private isLikelyPatientNameUtterance(text?: string, knownPatientName?: string): boolean {
    const value = (text ?? '').trim();
    if (!value) {
      return false;
    }

    const extracted = this.extractPatientName(value);
    if (!extracted) {
      return false;
    }

    const normalizedValue = value.toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
    const normalizedExtracted = extracted.toLowerCase().replace(/\s+/g, ' ').trim();
    const normalizedKnownName = (knownPatientName ?? '')
      .toLowerCase()
      .replace(/[^a-z\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    return (
      normalizedValue === normalizedExtracted ||
      normalizedValue === `name ${normalizedExtracted}` ||
      normalizedValue === `my name is ${normalizedExtracted}` ||
      normalizedValue === `patient name is ${normalizedExtracted}` ||
      (!!normalizedKnownName && normalizedValue === normalizedKnownName)
    );
  }

  private cleanPatientName(value?: string): string | undefined {
    if (!value) return undefined;

    const fillerWords = new Set([
      'a',
      'am',
      'appointment',
      'book',
      'booking',
      'call',
      'for',
      'hello',
      'hey',
      'hi',
      'i',
      'id',
      'is',
      'me',
      'mobile',
      'my',
      'name',
      'new',
      'number',
      'patient',
      'phone',
      'please',
      'slot',
      'ocean',
      'this',
      'to',
      'vanakkam',
      'want',
    ]);

    const sanitized = value
      .replace(/PAT[-\w]+/gi, ' ')
      .replace(/\d+/g, ' ')
      .replace(/[^a-zA-Z\s.'-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!sanitized) {
      return undefined;
    }

    const tokens = sanitized
      .split(' ')
      .map((token) => token.trim())
      .filter(Boolean);

    while (tokens.length && fillerWords.has(tokens[0].toLowerCase())) {
      tokens.shift();
    }

    while (tokens.length && fillerWords.has(tokens[tokens.length - 1].toLowerCase())) {
      tokens.pop();
    }

    if (!tokens.length) {
      return undefined;
    }

    const candidate = tokens.join(' ').trim();
    if (!candidate || candidate.length < 2) {
      return undefined;
    }

    const lowerCandidate = candidate.toLowerCase();
    if (fillerWords.has(lowerCandidate)) {
      return undefined;
    }

    return candidate.length <= 120 ? candidate : candidate.slice(0, 120);
  }

  private shouldReplacePatientName(currentName?: string | null, nextName?: string | null): boolean {
    const current = this.cleanPatientName(currentName ?? undefined);
    const next = this.cleanPatientName(nextName ?? undefined);

    if (!next) {
      return false;
    }

    if (!current) {
      return true;
    }

    if (this.isWeakPatientName(current) && !this.isWeakPatientName(next)) {
      return true;
    }

    return current.toLowerCase() !== next.toLowerCase() && next.length > current.length;
  }

  private isWeakPatientName(value: string): boolean {
    const normalized = value.toLowerCase().trim();
    return ['hello', 'hey', 'hi', 'name', 'patient', 'unknown'].includes(normalized);
  }

  private buildAppointmentConfirmation(appointment: any): string {
    const patientName = this.cleanPatientName(appointment.patientName) || appointment.patientName || 'Unknown patient';
    const reasonForVisit = appointment.reasonForVisit || 'General consultation';
    const doctorName = appointment.doctorName || 'Unknown doctor';
    const departmentName = appointment.departmentName || 'Unknown department';
    const appointmentDate = this.formatDateForSpeech(appointment.appointmentDate);
    const appointmentTime = this.formatTimeForSpeech(appointment.appointmentTime);
    const phoneNumber = appointment.phoneNumber || 'Not available';
    const patientCode = appointment.patientCode || 'Not available';
    const appointmentCode = appointment.appointmentCode || 'Not available';

    return `Appointment booked successfully. Patient name ${patientName}. Reason for visit ${reasonForVisit}. Doctor ${doctorName}, ${departmentName} department. Date ${appointmentDate}. Slot ${appointmentTime}. Phone number ${phoneNumber}. Patient ID ${patientCode}. Appointment ID ${appointmentCode}.`;
  }

  private buildExistingAppointmentSummary(appointment: any): string {
    const patientName = this.cleanPatientName(appointment.patientName) || appointment.patientName || 'Unknown patient';
    const doctorName = appointment.doctorName || 'Unknown doctor';
    const departmentName = appointment.departmentName || 'Unknown department';
    const appointmentDate = this.formatDateForSpeech(appointment.appointmentDate);
    const appointmentTime = this.formatTimeForSpeech(appointment.appointmentTime);
    const patientCode = appointment.patientCode || 'Not available';
    const appointmentCode = appointment.appointmentCode || 'Not available';

    return `Patient name ${patientName}. Doctor ${doctorName}, ${departmentName} department. Date ${appointmentDate}. Slot ${appointmentTime}. Patient ID ${patientCode}. Appointment ID ${appointmentCode}.`;
  }

  private buildCancelledAppointmentSummary(appointment: any): string {
    const doctorName = appointment.doctorName || 'Unknown doctor';
    const departmentName = appointment.departmentName || 'Unknown department';
    const appointmentDate = this.formatDateForSpeech(appointment.appointmentDate);
    const appointmentTime = this.formatTimeForSpeech(appointment.appointmentTime);

    return `Your appointment with ${doctorName}, ${departmentName} department, on ${appointmentDate} at ${appointmentTime} has been cancelled.`;
  }

  private buildDoctorDirectorySummary(doctors: any[]): string {
    if (!doctors.length) {
      return 'No doctors were found in the backend directory for that request right now.';
    }

    const grouped = new Map<string, string[]>();
    for (const doctor of doctors) {
      const departmentName = String(doctor.departmentName || 'General');
      const doctorName = String(doctor.doctorName || '').trim();
      if (!doctorName) continue;
      const list = grouped.get(departmentName) || [];
      list.push(doctorName);
      grouped.set(departmentName, list);
    }

    const summary = Array.from(grouped.entries())
      .map(([departmentName, names]) => `${departmentName}: ${names.join(', ')}`)
      .join('. ');

    return `Current backend doctor directory is ${summary}.`;
  }

  async findConflictingAppointment(
    patientId: string,
    doctorId: string,
    date: string,
    time: string,
    excludeAppointmentId?: string,
  ): Promise<(any & { sameDoctor: boolean }) | null> {
    // "Same person" = same mobile, even if older data has two patient rows for it.
    // Every kind of conflict is on the requested date, so only that day is read.
    const patientIds = await this.samePersonPatientIds(patientId);
    const sameDay = await this.appointmentRepository
      .createQueryBuilder('appointment')
      .where('appointment.PatientId IN (:...patientIds)', { patientIds })
      .andWhere('appointment.AppointmentStatus IN (:...statuses)', { statuses: ['booked', 'rescheduled'] })
      .andWhere('appointment.AppointmentDate = :date', { date })
      .getMany();
    const others = excludeAppointmentId
      ? sameDay.filter((item) => item.appointmentId.toLowerCase() !== excludeAppointmentId.toLowerCase())
      : sameDay;

    const hit = findBookingConflict(others, { doctorId, date, time }, (item) => ({
      doctorId: item.doctorId,
      date: toDateOnly(item.appointmentDate),
      time: toTimeText(item.appointmentTime),
    }));
    if (!hit) return null;
    return { ...(await this.getAppointmentDetails(hit.row.appointmentId)), sameDoctor: hit.sameDoctor };
  }

  private async findActiveAppointmentForPatient(patientId: string): Promise<any | null> {
    const appointment = await this.appointmentRepository
      .createQueryBuilder('appointment')
      .where('appointment.PatientId = :patientId', { patientId })
      .andWhere('appointment.AppointmentStatus IN (:...statuses)', {
        statuses: ['booked', 'rescheduled'],
      })
      .andWhere('appointment.AppointmentDate >= :today', { today: this.currentLocalDate() })
      .orderBy('appointment.AppointmentDate', 'DESC')
      .addOrderBy('appointment.AppointmentTime', 'DESC')
      .getOne();

    if (!appointment) {
      return null;
    }

    return this.getAppointmentDetails(appointment.appointmentId);
  }

  private formatDateForSpeech(value?: unknown): string {
    if (!value) {
      return 'not available';
    }

    const parsed =
      value instanceof Date
        ? value
        : this.tryParseDateValue(String(value).trim());

    if (!parsed || Number.isNaN(parsed.getTime())) {
      const raw = String(value).trim();
      return raw || 'not available';
    }

    return parsed.toLocaleDateString('en-IN', {
      weekday: 'short',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  }

  private formatTimeForSpeech(value?: unknown): string {
    if (!value) {
      return 'not available';
    }

    if (value instanceof Date) {
      return value.toLocaleTimeString('en-IN', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      });
    }

    const raw = String(value).trim();
    const match = raw.match(/^(\d{2}):(\d{2})/);
    if (!match) {
      const parsed = this.tryParseDateValue(raw);
      if (parsed && !Number.isNaN(parsed.getTime())) {
        return parsed.toLocaleTimeString('en-IN', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        });
      }
      return raw;
    }

    const hour = Number(match[1]);
    const minute = Number(match[2]);
    const period = hour >= 12 ? 'PM' : 'AM';
    const hour12 = hour % 12 || 12;
    return `${String(hour12).padStart(2, '0')}:${String(minute).padStart(2, '0')} ${period}`;
  }

  private tryParseDateValue(raw: string): Date | undefined {
    if (!raw) {
      return undefined;
    }

    const isoDateMatch = raw.match(/^(\d{4}-\d{2}-\d{2})/);
    if (isoDateMatch) {
      const [year, month, day] = isoDateMatch[1].split('-').map(Number);
      return new Date(year, month - 1, day);
    }

    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }

  private resolveDate(currentDate?: string, utterance?: string): string | undefined {
    if (currentDate?.trim()) {
      return currentDate.trim();
    }

    const text = (utterance ?? '').toLowerCase();
    if (!text) return undefined;
    if (text.includes('today')) return this.currentLocalDate();
    if (text.includes('tomorrow')) return this.offsetLocalDate(1);
    const match = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
    return match?.[1];
  }

  private resolveTime(currentTime?: string, utterance?: string): string | undefined {
    if (currentTime?.trim()) {
      return currentTime.trim();
    }

    const text = (utterance ?? '').toLowerCase();
    if (!text) return undefined;
    const hhmm = text.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/);
    if (!hhmm) return undefined;

    let hour = Number(hhmm[1]);
    const minute = hhmm[2] ? Number(hhmm[2]) : 0;
    const meridian = hhmm[3];

    if (meridian === 'pm' && hour < 12) hour += 12;
    if (meridian === 'am' && hour === 12) hour = 0;

    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`;
  }

  private currentLocalDate(): string {
    return this.offsetLocalDate(0);
  }

  private offsetLocalDate(offset: number): string {
    const value = new Date();
    value.setDate(value.getDate() + offset);
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  private async matchDepartmentId(utterance?: string): Promise<string | undefined> {
    const value = (utterance ?? '').toLowerCase();
    if (!value) return undefined;
    const departments = await this.listDepartments();
    return departments.find((item) => value.includes(item.departmentName.toLowerCase()))?.departmentId;
  }

  private async matchDoctorId(
    departmentId: string,
    utterance?: string,
    date?: string,
  ): Promise<string | undefined> {
    const value = (utterance ?? '').toLowerCase();
    if (!value) return undefined;
    const doctors = await this.listAvailableDoctors(departmentId, date);
    return doctors.find((item) => value.includes(String(item.doctorName).toLowerCase().replace(/^dr\.?\s*/i, '')) || value.includes(String(item.doctorName).toLowerCase()))?.doctorId;
  }

  /**
   * Appointment times are whole minutes (HH:MM:00). Seconds or milliseconds
   * from a request used to be stored as given, so "09:00:00.155" and
   * "09:00:00.300" looked like different bookings to the duplicate check.
   */
  private normalizeTime(value: string): string {
    const trimmed = value.trim();
    if (/^\d{2}:\d{2}(:\d{2}(\.\d{1,7})?)?$/.test(trimmed)) {
      return `${trimmed.slice(0, 5)}:00`;
    }
    throw new BadRequestException('Invalid appointment time format. Use HH:mm or HH:mm:ss.');
  }

  private async findScheduleByDoctorDateTime(
    doctorId: string,
    scheduleDate: string,
    startTime: string,
  ): Promise<DoctorScheduleEntity | null> {
    const normalizedTime = this.normalizeTime(startTime).slice(0, 8);

    return this.scheduleRepository
      .createQueryBuilder('schedule')
      .where('schedule.DoctorId = :doctorId', { doctorId })
      .andWhere('schedule.ScheduleDate = :scheduleDate', { scheduleDate })
      .andWhere("CONVERT(VARCHAR(8), schedule.StartTime, 108) = :startTime", {
        startTime: normalizedTime,
      })
      .getOne();
  }

  private async seedHospitalMetadata(domainId: string, organizationName: string): Promise<void> {
    const intents = [
      ['book-appointment', 'Book Appointment', 'Book an appointment with a doctor'],
      ['verify-appointment', 'Verify Appointment', 'Verify an existing appointment'],
      ['billing', 'Billing Details', 'Get hospital billing details'],
      ['lab-report', 'Lab Report Status', 'Check lab report status'],
      ['reschedule', 'Reschedule Appointment', 'Reschedule an appointment'],
      ['cancel', 'Cancel Appointment', 'Cancel an appointment'],
    ] as const;

    for (const [intentCode, intentLabel, description] of intents) {
      const exists = await this.domainIntentRepository.findOne({ where: { domainId, intentCode } });
      if (!exists) {
        await this.domainIntentRepository.save(
          this.domainIntentRepository.create({
            domainId,
            intentCode,
            intentLabel,
            description,
            priority: 100,
            isActive: true,
          }),
        );
      }
    }

    const rules = [
      ['rule', 'Keep responses short and suitable for voice calls.'],
      ['rule', 'Ask only one question at a time.'],
      ['compliance', 'Do not disclose patient-sensitive details without patient verification.'],
    ] as const;

    for (const [ruleType, ruleText] of rules) {
      const exists = await this.domainRuleRepository.findOne({ where: { domainId, ruleType, ruleText } });
      if (!exists) {
        await this.domainRuleRepository.save(
          this.domainRuleRepository.create({
            domainId,
            ruleType,
            ruleText,
            priority: 100,
            isActive: true,
          }),
        );
      }
    }

    const prompts = [
      ['welcome', `Welcome to ${organizationName}. Please tell me how I can help you today.`],
      ['fallback', 'I can help with appointments, billing, lab reports, reschedule, and cancellation.'],
      ['escalation', 'Connecting you to a hospital operator.'],
      ['system', `You are the IVR assistant for ${organizationName}. Keep responses concise and voice-friendly.`],
    ] as const;

    for (const [promptType, templateText] of prompts) {
      const exists = await this.promptTemplateRepository.findOne({ where: { domainId, promptType } });
      if (!exists) {
        await this.promptTemplateRepository.save(
          this.promptTemplateRepository.create({
            domainId,
            promptType,
            templateText,
            versionNo: 1,
            isActive: true,
          }),
        );
      }
    }

    const tools = [
      ['get_available_doctors', 'Fetch doctors available for appointments', 'hospital.getAvailableDoctors', '{"type":"object","properties":{"departmentId":{"type":"string"},"date":{"type":"string"}}}'],
      ['get_doctor_slots', 'Fetch slots for a doctor', 'hospital.getDoctorSlots', '{"type":"object","properties":{"doctorId":{"type":"string"},"date":{"type":"string"}},"required":["doctorId"]}'],
      ['create_patient', 'Create or update a patient record', 'hospital.createPatient', '{"type":"object","properties":{"fullName":{"type":"string"},"phoneNumber":{"type":"string"}},"required":["fullName","phoneNumber"]}'],
      ['book_appointment', 'Book a hospital appointment', 'hospital.createAppointment', '{"type":"object","properties":{"doctorId":{"type":"string"},"departmentId":{"type":"string"},"appointmentDate":{"type":"string"},"appointmentTime":{"type":"string"}},"required":["doctorId","departmentId","appointmentDate","appointmentTime"]}'],
      ['verify_appointment', 'Verify a patient appointment', 'hospital.verifyAppointment', '{"type":"object","properties":{"patientCode":{"type":"string"},"phoneNumber":{"type":"string"}}}'],
      ['get_billing', 'Fetch hospital billing details', 'hospital.getBilling', '{"type":"object","properties":{"patientCode":{"type":"string"},"phoneNumber":{"type":"string"}}}'],
      ['get_lab_reports', 'Fetch hospital lab report status', 'hospital.getLabReports', '{"type":"object","properties":{"patientCode":{"type":"string"},"phoneNumber":{"type":"string"}}}'],
    ] as const;

    for (const [toolName, description, handlerName, schemaJson] of tools) {
      const exists = await this.toolDefinitionRepository.findOne({ where: { domainId, toolName } });
      if (!exists) {
        await this.toolDefinitionRepository.save(
          this.toolDefinitionRepository.create({
            domainId,
            toolName,
            description,
            handlerName,
            schemaJson,
            isActive: true,
          }),
        );
      }
    }
  }

  private async seedDepartments(domainId: string): Promise<DepartmentEntity[]> {
    const seeds = [
      ['cardiology', 'Cardiology'],
      ['orthopedics', 'Orthopedics'],
      ['neurology', 'Neurology'],
      ['pediatrics', 'Pediatrics'],
    ] as const;

    const created: DepartmentEntity[] = [];
    for (const [departmentCode, departmentName] of seeds) {
      let department = await this.departmentRepository.findOne({ where: { domainId, departmentCode } });
      if (!department) {
        department = await this.departmentRepository.save(
          this.departmentRepository.create({
            domainId,
            departmentCode,
            departmentName,
            isActive: true,
          }),
        );
      }
      created.push(department);
    }

    return created;
  }

  private async seedDoctors(domainId: string, departments: DepartmentEntity[]): Promise<DoctorEntity[]> {
    const byCode = new Map(departments.map((item) => [item.departmentCode, item]));
    const seeds = [
      ['DOC-CAR-001', 'Dr. Ravi Kumar', 'cardiology', 'Cardiologist'],
      ['DOC-CAR-002', 'Dr. Anita Shah', 'cardiology', 'Interventional Cardiologist'],
      ['DOC-ORT-001', 'Dr. Manoj Kumar', 'orthopedics', 'Orthopedic Surgeon'],
      ['DOC-NEU-001', 'Dr. Priya Raman', 'neurology', 'Neurologist'],
      ['DOC-PED-001', 'Dr. Meera Nair', 'pediatrics', 'Pediatrician'],
    ] as const;

    const created: DoctorEntity[] = [];
    for (const [doctorCode, doctorName, departmentCode, specialization] of seeds) {
      let doctor = await this.doctorRepository.findOne({ where: { doctorCode } });
      if (!doctor) {
        doctor = await this.doctorRepository.save(
          this.doctorRepository.create({
            domainId,
            departmentId: byCode.get(departmentCode)!.departmentId,
            doctorCode,
            doctorName,
            specialization,
            qualification: 'MBBS, MD',
            availabilityStatus: 'available',
            consultationFee: '500.00',
            isActive: true,
          }),
        );
      }
      created.push(doctor);
    }

    return created;
  }

  /**
   * Make sure every doctor has the standard OPD slots for the next week.
   *
   * One query reads the existing slots for all the doctors at once and the
   * missing ones are inserted in bulk. (This used to run one SELECT per
   * doctor × day × slot — over a thousand queries per call once a real
   * hospital's doctor list was imported.)
   */
  private async seedSchedules(doctors: DoctorEntity[]): Promise<DoctorScheduleEntity[]> {
    if (doctors.length === 0) return [];

    const dates = upcomingIstDates(7);
    const times = [
      ['09:00:00', '10:00:00'],
      ['10:00:00', '11:00:00'],
      ['16:00:00', '17:00:00'],
    ] as const;

    const doctorIds = doctors.map((doctor) => doctor.doctorId);
    const loadExisting = () =>
      this.scheduleRepository
        .createQueryBuilder('schedule')
        .where('schedule.DoctorId IN (:...doctorIds)', { doctorIds })
        .andWhere('schedule.ScheduleDate BETWEEN :first AND :last', {
          first: dates[0],
          last: dates[dates.length - 1],
        })
        .getMany();

    const keyOf = (doctorId: string, date: string, time: string) =>
      `${doctorId.toLowerCase()}|${date}|${time.slice(0, 5)}`;
    const existing = await loadExisting();
    const have = new Set(
      existing.map((schedule) =>
        keyOf(schedule.doctorId, toDateOnly(schedule.scheduleDate), toTimeText(schedule.startTime)),
      ),
    );

    const missing: Partial<DoctorScheduleEntity>[] = [];
    for (const doctor of doctors) {
      for (const date of dates) {
        for (const [startTime, endTime] of times) {
          if (have.has(keyOf(doctor.doctorId, date, startTime))) continue;
          missing.push({
            doctorId: doctor.doctorId,
            scheduleDate: date,
            startTime,
            endTime,
            maxSlots: 5,
            availableSlots: 5,
            status: 'open',
            createdAt: new Date(),
            updatedAt: new Date(),
          });
        }
      }
    }

    // SQL Server allows 2100 parameters per statement; 9 columns per row.
    for (let index = 0; index < missing.length; index += 200) {
      await this.scheduleRepository.insert(missing.slice(index, index + 200) as DoctorScheduleEntity[]);
    }

    return missing.length ? loadExisting() : existing;
  }

  private async ensureSchedulesForActiveDoctors(departmentId?: string): Promise<void> {
    const where = departmentId
      ? { isActive: true, departmentId }
      : { isActive: true };

    const doctors = await this.doctorRepository.find({ where });
    if (doctors.length === 0) {
      return;
    }

    await this.seedSchedules(doctors);
  }

  private async ensureSchedulesForDoctor(doctorId: string): Promise<void> {
    const doctor = await this.doctorRepository.findOne({ where: { doctorId, isActive: true } });
    if (!doctor) {
      return;
    }

    await this.seedSchedules([doctor]);
  }

  /* ───────────── Helpers used by the voice assistant's tools ───────────── */

  /** Public view of one appointment (patient, doctor, department joined). */
  async getAppointment(appointmentId: string): Promise<any> {
    return this.getAppointmentDetails(appointmentId);
  }

  /** The hospital (domain) an appointment belongs to: its doctor's. Null if unknown. */
  async appointmentDomainId(appointmentId: string): Promise<string | null> {
    const appointment = await this.appointmentRepository.findOne({ where: { appointmentId } });
    return appointment ? this.doctorDomainId(appointment.doctorId) : null;
  }

  async doctorDomainId(doctorId: string): Promise<string | null> {
    return (await this.doctorRepository.findOne({ where: { doctorId } }))?.domainId ?? null;
  }

  async patientDomainId(patientId: string): Promise<string | null> {
    return (await this.patientRepository.findOne({ where: { patientId } }))?.domainId ?? null;
  }

  /** A patient's appointment by its spoken reference (last 6 characters of the code). */
  async findPatientAppointmentByReference(patientId: string, reference: string): Promise<AppointmentEntity | null> {
    const ref = reference.replace(/[^a-z0-9]/gi, '').toUpperCase();
    if (ref.length < 4) return null;
    return this.appointmentRepository
      .createQueryBuilder('appointment')
      .where('appointment.PatientId = :patientId', { patientId })
      .andWhere('UPPER(REPLACE(appointment.AppointmentCode, \'-\', \'\')) LIKE :suffix', { suffix: `%${ref}` })
      .orderBy('appointment.AppointmentDate', 'DESC')
      .getOne();
  }

  /** Today and later, not cancelled, earliest first. */
  async listUpcomingAppointmentsForPatient(patientId: string): Promise<any[]> {
    // Same person = same mobile, as in findConflictingAppointment.
    const patientIds = new Set((await this.samePersonPatientIds(patientId)).map((id) => String(id).toLowerCase()));
    const rows = await this.listAppointments({});
    const today = upcomingIstDates(1)[0];
    return rows
      .filter(
        (row) =>
          patientIds.has(String(row.patientId).toLowerCase()) &&
          row.appointmentStatus !== 'cancelled' &&
          toDateOnly(row.appointmentDate) >= today,
      )
      .reverse();
  }
}

/** What staff / the API caller is told when a booking or move is a duplicate. */
function conflictMessage(conflict: any): string {
  const date = toDateOnly(conflict.appointmentDate);
  const time = toTimeText(conflict.appointmentTime).slice(0, 5);
  return conflict.sameDoctor
    ? `This patient already has an appointment with ${conflict.doctorName} on ${date} at ${time}; reschedule that one or choose another date.`
    : `This patient already has another appointment on ${date} at ${time}; choose another time.`;
}

/** India Standard Time calendar dates, today first (YYYY-MM-DD). */
export function upcomingIstDates(count: number): string[] {
  const istNow = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  return Array.from({ length: count }, (_, index) => {
    const day = new Date(istNow);
    day.setUTCDate(istNow.getUTCDate() + index);
    return day.toISOString().slice(0, 10);
  });
}

const pad2 = (value: number) => String(value).padStart(2, '0');

/**
 * Normalise a DATE column value (string or Date) to YYYY-MM-DD.
 *
 * Raw queries return DATE/TIME columns as JS Dates built from the stored
 * value in *local* time (TypeORM runs the SQL Server driver with
 * useUTC=false), so local getters give back exactly what is in the table.
 * Reading them as UTC shifted every value by the server's offset — 5:30 h
 * in India, turning "14 Nov 16:00" into "13 Nov 10:30".
 */
/**
 * Value for a TIME column. TypeORM's SQL Server driver turns a time string
 * into `new Date()` with the hours/minutes/seconds set but the current
 * milliseconds kept, so "09:00:00" was stored as 09:00:00.441 — and two
 * bookings of the same slot no longer looked identical. A Date with
 * milliseconds zeroed is passed through unchanged.
 */
export function timeColumnValue(hhmmss: string): any {
  const [hours, minutes, seconds] = hhmmss.split(':').map((part) => parseInt(part, 10) || 0);
  const value = new Date();
  value.setHours(hours, minutes, seconds, 0);
  return value;
}

export function toDateOnly(value: unknown): string {
  if (value instanceof Date) return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;
  return String(value ?? '').slice(0, 10);
}

/** Normalise a TIME column value to HH:MM:SS (see toDateOnly for Dates). */
export function toTimeText(value: unknown): string {
  if (value instanceof Date) return `${pad2(value.getHours())}:${pad2(value.getMinutes())}:${pad2(value.getSeconds())}`;
  const text = String(value ?? '');
  return /^\d{2}:\d{2}$/.test(text) ? `${text}:00` : text.slice(0, 8);
}

/** Limit a patient query to one hospital (no-op without a domain). */
function inDomain(query: SelectQueryBuilder<PatientEntity>, domainId?: string | null): SelectQueryBuilder<PatientEntity> {
  return domainId ? query.andWhere('patient.DomainId = :patientDomainId', { patientDomainId: domainId }) : query;
}

function sameId(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();
}
