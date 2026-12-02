import { Body, Controller, Get, Optional, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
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

@Controller('hospital')
@RequirePermissions('doctors:read')
export class HospitalController {
  constructor(
    private readonly hospitalService: HospitalService,
    private readonly cache: CacheService,
    private readonly doctorImport: DoctorImportService,
    @Optional() private readonly reminders?: RemindersService,
  ) {}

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
  ) {
    const result = await this.doctorImport.apply({
      doctors: body?.doctors,
      deactivateMissing: Boolean(body?.deactivateMissing),
      organizationName: body?.organizationName,
    });
    this.cache.invalidatePrefix('hospital:');
    this.cache.invalidatePrefix('domains:');
    return result;
  }

  @RequirePermissions('ivr_config:write')
  @Post('bootstrap')
  async bootstrap(@Body() payload: BootstrapHospitalDto) {
    this.cache.invalidatePrefix('hospital:');
    return this.hospitalService.bootstrap(payload);
  }

  @Get('departments')
  async listDepartments() {
    return this.cache.getOrSet('hospital:departments', async () => ({
      items: await this.hospitalService.listDepartments(),
    }), 120_000); // 2 min cache — departments rarely change
  }

  @Get('doctors')
  async listDoctors(@Query('departmentId') departmentId?: string) {
    const key = departmentId ? `hospital:doctors:${departmentId}` : 'hospital:doctors:all';
    return this.cache.getOrSet(key, async () => ({
      items: await this.hospitalService.listDoctors(departmentId),
    }), 60_000);
  }

  @Get('doctors/available')
  async listAvailableDoctors(
    @Query('departmentId') departmentId?: string,
    @Query('date') date?: string,
  ) {
    return { items: await this.hospitalService.listAvailableDoctors(departmentId, date) };
  }

  /** Doctors listed twice under slightly different names. */
  @Get('doctors/duplicates')
  async duplicateDoctors() {
    return { groups: await this.hospitalService.findDuplicateDoctors() };
  }

  @RequirePermissions('doctors:write')
  @Audit({ action: 'doctor.set_active', resourceType: 'doctor', category: 'admin', idFrom: { param: 'doctorId' } })
  @Put('doctors/:doctorId/active')
  async setDoctorActive(@Param('doctorId', ParseUUIDPipe) doctorId: string, @Body() body: DoctorActiveDto) {
    this.cache.invalidatePrefix('hospital:');
    return this.hospitalService.setDoctorActive(doctorId, body.isActive);
  }

  @Get('doctors/:doctorId/slots')
  async getDoctorSlots(@Param('doctorId') doctorId: string, @Query('date') date?: string) {
    return { items: await this.hospitalService.getDoctorSlots(doctorId, date) };
  }

  @RequirePermissions('patients:write')
  @Audit({ action: 'patient.create_or_update', resourceType: 'patient', idFrom: { response: 'patientId' } })
  @Post('patients')
  async createPatient(@Body() payload: CreatePatientDto) {
    // Front-desk registration: the patient signs the hospital's consent form.
    return this.hospitalService.createPatient({
      ...payload,
      consentRecordedAt: new Date(),
      consentSource: 'front_desk',
      privacyNoticeVersion: (process.env.PRIVACY_NOTICE_VERSION || 'v1').trim().slice(0, 40),
    } as CreatePatientDto);
  }

  @RequirePermissions('patients:read')
  @Audit({ action: 'patient.lookup', resourceType: 'patient', idFrom: { query: ['patientCode', 'phone'] }, recordQuery: ['patientCode', 'phone'] })
  @Get('patients/lookup')
  async lookupPatient(@Query('patientCode') patientCode?: string, @Query('phone') phoneNumber?: string) {
    return this.hospitalService.lookupPatient(patientCode, phoneNumber);
  }

  @RequirePermissions('appointments:write')
  @Audit({ action: 'appointment.create', resourceType: 'appointment', idFrom: { response: 'appointmentId' } })
  @Post('appointments')
  async createAppointment(@Body() payload: CreateAppointmentDto) {
    this.cache.invalidatePrefix('hospital:appointments');
    const appointment = await this.hospitalService.createAppointment(payload);
    // Same confirmation SMS as an IVR booking (at most once per appointment).
    const sms = await this.reminders
      ?.sendTracked({
        type: 'booking_confirmed',
        dedupeKey: `booking_confirmation:${String(appointment.appointmentId).toLowerCase()}`,
        to: appointment.phoneNumber,
        body:
          `${reminderSettings().organizationName}: appointment confirmed with ${appointment.doctorName} (${appointment.departmentName}) on ` +
          `${toDateOnly(appointment.appointmentDate)} at ${toTimeText(appointment.appointmentTime).slice(0, 5)}. ` +
          `Ref ${referenceOf(appointment.appointmentCode)}. To cancel or change, call us.`,
        vars: {
          org: reminderSettings().organizationName,
          patient: appointment.patientName,
          doctor: appointment.doctorName,
          department: appointment.departmentName,
          date: toDateOnly(appointment.appointmentDate),
          time: toTimeText(appointment.appointmentTime).slice(0, 5),
          ref: referenceOf(appointment.appointmentCode),
        },
        patientId: appointment.patientId,
        appointmentId: appointment.appointmentId,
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
  ) {
    return this.hospitalService.verifyAppointment(patientCode, phoneNumber);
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
  ) {
    // Every filter must be part of the key, or one patient's result is served for another's query.
    const key = `hospital:appointments:${departmentId || 'all'}:${date || 'all'}:${status || 'all'}:${patientCode || 'all'}:${phoneNumber || 'all'}`;
    return this.cache.getOrSet(key, async () => ({
      items: await this.hospitalService.listAppointments({
        departmentId,
        date,
        status,
        patientCode,
        phoneNumber,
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
    this.cache.invalidatePrefix('hospital:appointments');
    return this.hospitalService.rescheduleAppointment(appointmentId, payload);
  }

  @RequirePermissions('appointments:write')
  @Audit({ action: 'appointment.cancel', resourceType: 'appointment', idFrom: { param: 'appointmentId' } })
  @Put('appointments/:appointmentId/cancel')
  async cancelAppointment(@Param('appointmentId') appointmentId: string) {
    this.cache.invalidatePrefix('hospital:appointments');
    return this.hospitalService.cancelAppointment(appointmentId);
  }

  @RequirePermissions('billing:read')
  @Audit({ action: 'billing.view', resourceType: 'billing', idFrom: { query: ['patientCode', 'phone'] }, recordQuery: ['patientCode', 'phone'] })
  @Get('billing')
  async getBilling(@Query('patientCode') patientCode?: string, @Query('phone') phoneNumber?: string) {
    return { items: await this.hospitalService.getBilling(patientCode, phoneNumber) };
  }

  @RequirePermissions('lab_reports:read')
  @Audit({ action: 'lab_report.view', resourceType: 'lab_report', idFrom: { query: ['patientCode', 'phone'] }, recordQuery: ['patientCode', 'phone'] })
  @Get('lab-reports')
  async getLabReports(@Query('patientCode') patientCode?: string, @Query('phone') phoneNumber?: string) {
    return { items: await this.hospitalService.getLabReports(patientCode, phoneNumber) };
  }

  @RequirePermissions('ivr_test:use')
  @Post('ivr/next')
  async runIvrStep(@Body() payload: HospitalIvrRequestDto) {
    return this.hospitalService.runIvrStep(payload);
  }
}
