import { BadRequestException, Body, Controller, Get, Optional, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IsBoolean } from 'class-validator';

class DoctorActiveDto {
  @IsBoolean()
  isActive!: boolean;
}
import { HospitalService } from './hospital.service';
import { CreatePatientDto } from './dto/create-patient.dto';
import { CreateAppointmentDto } from './dto/create-appointment.dto';
import { RescheduleAppointmentDto } from './dto/reschedule-appointment.dto';
import { HospitalIvrRequestDto } from './dto/hospital-ivr-request.dto';
import { BootstrapHospitalDto } from './dto/bootstrap-hospital.dto';
import { CacheService } from '../../common/cache.service';
import { DoctorImportService } from './doctor-import.service';
import { RemindersService, reminderSettings } from './reminders.service';
import { referenceOf } from './booking-reference';
import { toDateOnly, toTimeText } from './hospital.service';
import { RequirePermissions } from '../auth/auth.decorators';
import { Audit } from '../audit/audit.interceptor';
import { assertInScope, scopedDomainId } from '../auth/domain-scope';
import { DomainEntity } from '../domains/domain.entity';
import { industryOf } from '../auth/permissions';

/**
 * Hospital Workspace API. Every hospital is a domain: hospital staff work on
 * their own hospital only (whatever they send); the super admin sees every
 * hospital, and passes `?domainId=` to work on one.
 */
@Controller('hospital')
@RequirePermissions('doctors:read')
export class HospitalController {
  constructor(
    private readonly hospitalService: HospitalService,
    private readonly cache: CacheService,
    private readonly doctorImport: DoctorImportService,
    @Optional() private readonly reminders?: RemindersService,
    @Optional() @InjectRepository(DomainEntity) private readonly domains?: Repository<DomainEntity>,
  ) {}

  /** Hospital to read: the user's own; for the super admin their choice, or null = every hospital. */
  private readScope(requested?: string): string | null {
    return scopedDomainId() ?? (requested || null);
  }

  /** Hospital to change: the user's own; for the super admin their choice, or the only hospital there is. */
  private async writeTarget(requested?: string): Promise<DomainEntity> {
    const hospitals = ((await this.domains?.find()) ?? []).filter((domain) => industryOf(domain.industryType) === 'healthcare');
    const id = scopedDomainId() ?? requested;
    const target = id ? hospitals.find((domain) => domain.domainId.toLowerCase() === id.toLowerCase()) : hospitals.length === 1 ? hospitals[0] : undefined;
    if (!target) throw new BadRequestException(id ? 'That is not a hospital domain.' : 'Choose the hospital (domainId).');
    return target;
  }

  /**
   * Step 1 of the doctor import: search the web for a hospital's doctors.
   * Read-only — returns a list for an admin to review.
   * POST /api/hospital/doctor-import/search { hospitalName, city?, website? }
   */
  @RequirePermissions('doctors:write')
  @Post('doctor-import/search')
  async searchDoctorsOnWeb(@Body() body: { hospitalName?: string; city?: string; website?: string }) {
    return this.doctorImport.search({
      hospitalName: String(body?.hospitalName || ''),
      city: body?.city,
      website: body?.website,
    });
  }

  /**
   * Step 2: write the reviewed doctors into the directory.
   * POST /api/hospital/doctor-import/apply { doctors, deactivateMissing?, organizationName? }
   */
  @RequirePermissions('doctors:write')
  @Post('doctor-import/apply')
  async applyDoctorImport(
    @Body() body: { doctors?: unknown; deactivateMissing?: boolean; organizationName?: string },
    @Query('domainId') domainId?: string,
  ) {
    // Doctors always go into one hospital's directory: the user's own.
    const hospital = await this.writeTarget(domainId);
    const result = await this.doctorImport.apply({
      doctors: body?.doctors,
      deactivateMissing: Boolean(body?.deactivateMissing),
      organizationName: body?.organizationName,
      domainCode: hospital.domainCode,
    });
    this.cache.invalidatePrefix('hospital:');
    this.cache.invalidatePrefix('domains:');
    return result;
  }

  @RequirePermissions('ivr_config:write')
  @Post('bootstrap')
  async bootstrap(@Body() payload: BootstrapHospitalDto) {
    // A hospital admin can only set up their own hospital; the super admin any (new domains included).
    const scope = scopedDomainId();
    if (scope) payload = { ...payload, domainCode: (await this.writeTarget()).domainCode };
    this.cache.invalidatePrefix('hospital:');
    return this.hospitalService.bootstrap(payload);
  }

  @Get('departments')
  async listDepartments(@Query('domainId') domainId?: string) {
    const scope = this.readScope(domainId);
    return this.cache.getOrSet(`hospital:departments:${scope ?? 'all'}`, async () => ({
      items: await this.hospitalService.listDepartments(scope),
    }), 120_000); // 2 min cache — departments rarely change
  }

  @Get('doctors')
  async listDoctors(@Query('departmentId') departmentId?: string, @Query('domainId') domainId?: string) {
    const scope = this.readScope(domainId);
    const key = `hospital:doctors:${scope ?? 'all'}:${departmentId || 'all'}`;
    return this.cache.getOrSet(key, async () => ({
      items: await this.hospitalService.listDoctors(departmentId, scope),
    }), 60_000);
  }

  @Get('doctors/available')
  async listAvailableDoctors(
    @Query('departmentId') departmentId?: string,
    @Query('date') date?: string,
    @Query('domainId') domainId?: string,
  ) {
    return { items: await this.hospitalService.listAvailableDoctors(departmentId, date, this.readScope(domainId)) };
  }

  /** Doctors listed twice under slightly different names. */
  @Get('doctors/duplicates')
  async duplicateDoctors(@Query('domainId') domainId?: string) {
    return { groups: await this.hospitalService.findDuplicateDoctors(this.readScope(domainId)) };
  }

  @RequirePermissions('doctors:write')
  @Audit({ action: 'doctor.set_active', resourceType: 'doctor', category: 'admin', idFrom: { param: 'doctorId' } })
  @Put('doctors/:doctorId/active')
  async setDoctorActive(@Param('doctorId', ParseUUIDPipe) doctorId: string, @Body() body: DoctorActiveDto) {
    assertInScope(await this.hospitalService.doctorDomainId(doctorId), 'Doctor');
    this.cache.invalidatePrefix('hospital:');
    return this.hospitalService.setDoctorActive(doctorId, body.isActive);
  }

  @Get('doctors/:doctorId/slots')
  async getDoctorSlots(@Param('doctorId', ParseUUIDPipe) doctorId: string, @Query('date') date?: string) {
    assertInScope(await this.hospitalService.doctorDomainId(doctorId), 'Doctor');
    return { items: await this.hospitalService.getDoctorSlots(doctorId, date) };
  }

  @RequirePermissions('patients:write')
  @Audit({ action: 'patient.create_or_update', resourceType: 'patient', idFrom: { response: 'patientId' } })
  @Post('patients')
  async createPatient(@Body() payload: CreatePatientDto, @Query('domainId') domainId?: string) {
    const hospital = await this.writeTarget(domainId);
    // Front-desk registration: the patient signs the hospital's consent form.
    return this.hospitalService.createPatient(
      {
        ...payload,
        consentRecordedAt: new Date(),
        consentSource: 'front_desk',
        privacyNoticeVersion: (process.env.PRIVACY_NOTICE_VERSION || 'v1').trim().slice(0, 40),
      } as CreatePatientDto,
      hospital.domainId,
    );
  }

  @RequirePermissions('patients:read')
  @Audit({ action: 'patient.lookup', resourceType: 'patient', idFrom: { query: ['patientCode', 'phone'] }, recordQuery: ['patientCode', 'phone'] })
  @Get('patients/lookup')
  async lookupPatient(@Query('patientCode') patientCode?: string, @Query('phone') phoneNumber?: string, @Query('domainId') domainId?: string) {
    return this.hospitalService.lookupPatient(patientCode, phoneNumber, this.readScope(domainId));
  }

  @RequirePermissions('appointments:write')
  @Audit({ action: 'appointment.create', resourceType: 'appointment', idFrom: { response: 'appointmentId' } })
  @Post('appointments')
  async createAppointment(@Body() payload: CreateAppointmentDto, @Query('domainId') domainId?: string) {
    // The booking belongs to the doctor's hospital, which must be the user's own.
    const doctorDomain = await this.hospitalService.doctorDomainId(payload.doctorId);
    assertInScope(doctorDomain, 'Doctor');
    const hospital = await this.writeTarget(scopedDomainId() ?? domainId ?? doctorDomain ?? undefined);
    this.cache.invalidatePrefix('hospital:appointments');
    const appointment = await this.hospitalService.createAppointment(payload, hospital.domainId);
    const organizationName = hospital.organizationName || reminderSettings().organizationName;
    // Same confirmation SMS as an IVR booking (at most once per appointment).
    const sms = await this.reminders
      ?.sendTracked({
        type: 'booking_confirmed',
        dedupeKey: `booking_confirmation:${String(appointment.appointmentId).toLowerCase()}`,
        to: appointment.phoneNumber,
        body:
          `${organizationName}: appointment confirmed with ${appointment.doctorName} (${appointment.departmentName}) on ` +
          `${toDateOnly(appointment.appointmentDate)} at ${toTimeText(appointment.appointmentTime).slice(0, 5)}. ` +
          `Ref ${referenceOf(appointment.appointmentCode)}. To cancel or change, call us.`,
        vars: {
          org: organizationName,
          patient: appointment.patientName,
          doctor: appointment.doctorName,
          department: appointment.departmentName,
          date: toDateOnly(appointment.appointmentDate),
          time: toTimeText(appointment.appointmentTime).slice(0, 5),
          ref: referenceOf(appointment.appointmentCode),
        },
        patientId: appointment.patientId,
        appointmentId: appointment.appointmentId,
        domainId: hospital.domainId,
      })
      .catch(() => 'failed');
    return { ...appointment, reference: referenceOf(appointment.appointmentCode), sms: sms ?? 'not_configured' };
  }

  @RequirePermissions('appointments:read')
  @Audit({ action: 'appointment.verify', resourceType: 'appointment', idFrom: { query: ['patientCode', 'phone'] }, recordQuery: ['patientCode', 'phone'] })
  @Get('appointments/verify')
  async verifyAppointment(
    @Query('patientCode') patientCode?: string,
    @Query('phone') phoneNumber?: string,
    @Query('domainId') domainId?: string,
  ) {
    return this.hospitalService.verifyAppointment(patientCode, phoneNumber, this.readScope(domainId));
  }

  @RequirePermissions('appointments:read')
  @Audit({ action: 'appointment.list', resourceType: 'appointment', idFrom: { query: ['patientCode', 'phone', 'date'] }, recordQuery: ['patientCode', 'phone', 'date', 'status', 'departmentId'] })
  @Get('appointments')
  async listAppointments(
    @Query('departmentId') departmentId?: string,
    @Query('date') date?: string,
    @Query('status') status?: string,
    @Query('patientCode') patientCode?: string,
    @Query('phone') phoneNumber?: string,
    @Query('domainId') domainId?: string,
  ) {
    const scope = this.readScope(domainId);
    // Every filter (and the hospital) must be part of the key, or one patient's result is served for another's query.
    const key = `hospital:appointments:${scope ?? 'all'}:${departmentId || 'all'}:${date || 'all'}:${status || 'all'}:${patientCode || 'all'}:${phoneNumber || 'all'}`;
    return this.cache.getOrSet(key, async () => ({
      items: await this.hospitalService.listAppointments({
        departmentId,
        date,
        status,
        patientCode,
        phoneNumber,
        domainId: scope,
      }),
    }), 15_000); // 15s cache for appointments
  }

  @RequirePermissions('appointments:write')
  @Audit({ action: 'appointment.reschedule', resourceType: 'appointment', idFrom: { param: 'appointmentId' } })
  @Put('appointments/:appointmentId/reschedule')
  async rescheduleAppointment(
    @Param('appointmentId') appointmentId: string,
    @Body() payload: RescheduleAppointmentDto,
  ) {
    assertInScope(await this.hospitalService.appointmentDomainId(appointmentId), 'Appointment');
    this.cache.invalidatePrefix('hospital:appointments');
    return this.hospitalService.rescheduleAppointment(appointmentId, payload);
  }

  @RequirePermissions('appointments:write')
  @Audit({ action: 'appointment.cancel', resourceType: 'appointment', idFrom: { param: 'appointmentId' } })
  @Put('appointments/:appointmentId/cancel')
  async cancelAppointment(@Param('appointmentId') appointmentId: string) {
    assertInScope(await this.hospitalService.appointmentDomainId(appointmentId), 'Appointment');
    this.cache.invalidatePrefix('hospital:appointments');
    return this.hospitalService.cancelAppointment(appointmentId);
  }

  @RequirePermissions('billing:read')
  @Audit({ action: 'billing.view', resourceType: 'billing', idFrom: { query: ['patientCode', 'phone'] }, recordQuery: ['patientCode', 'phone'] })
  @Get('billing')
  async getBilling(@Query('patientCode') patientCode?: string, @Query('phone') phoneNumber?: string, @Query('domainId') domainId?: string) {
    return { items: await this.hospitalService.getBilling(patientCode, phoneNumber, this.readScope(domainId)) };
  }

  @RequirePermissions('lab_reports:read')
  @Audit({ action: 'lab_report.view', resourceType: 'lab_report', idFrom: { query: ['patientCode', 'phone'] }, recordQuery: ['patientCode', 'phone'] })
  @Get('lab-reports')
  async getLabReports(@Query('patientCode') patientCode?: string, @Query('phone') phoneNumber?: string, @Query('domainId') domainId?: string) {
    return { items: await this.hospitalService.getLabReports(patientCode, phoneNumber, this.readScope(domainId)) };
  }

  @RequirePermissions('ivr_test:use')
  @Post('ivr/next')
  async runIvrStep(@Body() payload: HospitalIvrRequestDto) {
    return this.hospitalService.runIvrStep(payload);
  }
}
