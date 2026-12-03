import { Logger, Module } from '@nestjs/common';
import { getRepositoryToken, TypeOrmModule } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import { DepartmentEntity } from './department.entity';
import { DoctorEntity } from './doctor.entity';
import { DoctorScheduleEntity } from './doctor-schedule.entity';
import { PatientEntity } from './patient.entity';
import { AppointmentEntity } from './appointment.entity';
import { BillingEntity } from './billing.entity';
import { LabReportEntity } from './lab-report.entity';
import { HospitalController } from './hospital.controller';
import { HospitalService } from './hospital.service';
import { HospitalToolsService } from './hospital-tools.service';
import { DoctorImportService } from './doctor-import.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { VerificationModule } from '../verification/verification.module';
import { DomainEntity } from '../domains/domain.entity';
import { DomainIntentEntity } from '../domain-intents/domain-intent.entity';
import { DomainRuleEntity } from '../domain-rules/domain-rule.entity';
import { PromptTemplateEntity } from '../prompt-templates/prompt-template.entity';
import { ToolDefinitionEntity } from '../tool-definitions/tool-definition.entity';
import { HMS_ADAPTER, HmsAdapter } from './hms/hms.types';
import { DatabaseHmsAdapter } from './hms/database-hms.adapter';
import { HttpHmsAdapter, httpHmsConfigFromEnv, httpHmsConfigProblems } from './hms/http-hms.adapter';
import { LabReportAccessService, OtpChallengeEntity, ReportAccessLinkEntity } from './lab-report-access.service';
import { HmsHealthController, ReportsController } from './reports.controller';
import { NotificationLogEntity, RemindersService } from './reminders.service';
import { DataProtectionModule } from '../data-protection/data-protection.module';
import { HmsAdapters } from './hms/hms-adapters';

/**
 * The deployment-default HMS (no specific hospital), used by health checks.
 * HMS_PROVIDER=database (default) uses the platform's own hospital tables;
 * HMS_PROVIDER=http calls an external HMS (docs/HMS_INTEGRATION.md). A broken
 * http configuration falls back to the database adapter with an error log,
 * so calls keep working. Each hospital's own adapter comes from HmsAdapters.
 */
export function createHmsAdapter(hospital: HospitalService, patients: Repository<PatientEntity>): HmsAdapter {
  const logger = new Logger('HmsAdapter');
  const provider = (process.env.HMS_PROVIDER || 'database').trim().toLowerCase();
  if (provider === 'http') {
    const config = httpHmsConfigFromEnv();
    const problems = httpHmsConfigProblems(config);
    if (!problems.length) {
      logger.log(`Using external HMS at ${new URL(config.baseUrl).host} (${config.authType}).`);
      return new HttpHmsAdapter(config);
    }
    logger.error(`HMS_PROVIDER=http is misconfigured (${problems.join(' ')}); using the built-in database.`);
  }
  return new DatabaseHmsAdapter(hospital, patients);
}

@Module({
  imports: [
    VerificationModule,
    TypeOrmModule.forFeature([
      DomainEntity,
      DomainIntentEntity,
      DomainRuleEntity,
      PromptTemplateEntity,
      ToolDefinitionEntity,
      DepartmentEntity,
      DoctorEntity,
      DoctorScheduleEntity,
      PatientEntity,
      AppointmentEntity,
      BillingEntity,
      LabReportEntity,
      OtpChallengeEntity,
      ReportAccessLinkEntity,
      NotificationLogEntity,
    ]),
    NotificationsModule,
    DataProtectionModule,
  ],
  controllers: [HospitalController, ReportsController, HmsHealthController],
  providers: [
    HospitalService,
    HospitalToolsService,
    DoctorImportService,
    LabReportAccessService,
    RemindersService,
    HmsAdapters,
    {
      provide: HMS_ADAPTER,
      useFactory: createHmsAdapter,
      inject: [HospitalService, getRepositoryToken(PatientEntity)],
    },
  ],
  exports: [HospitalService, HospitalToolsService, HMS_ADAPTER, HmsAdapters, RemindersService],
})
export class HospitalModule {}
