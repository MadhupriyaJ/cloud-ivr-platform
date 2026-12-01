import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { Column, DataSource, Entity, PrimaryColumn, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { PatientEntity } from '../hospital/patient.entity';
import { maskIdentifier } from '../../common/masking';

@Entity({ name: 'DataRetentionPolicies' })
export class DataRetentionPolicyEntity {
  @PrimaryColumn({ name: 'DataType', type: 'nvarchar', length: 60 })
  dataType!: string;

  /** Days to keep; null = keep indefinitely. */
  @Column({ name: 'RetentionDays', type: 'int', nullable: true })
  retentionDays!: number | null;

  @Column({ name: 'Description', type: 'nvarchar', length: 255, nullable: true })
  description!: string | null;

  @Column({ name: 'UpdatedAt', type: 'datetime2' })
  updatedAt!: Date;

  @Column({ name: 'UpdatedBy', type: 'nvarchar', length: 120, nullable: true })
  updatedBy!: string | null;
}

/** Removes or masks data of one type older than `cutoff`; returns rows affected. */
export type Purger = (cutoff: Date) => Promise<number>;

const DAY_MS = 86_400_000;
const BATCH = 2000;

/**
 * Technical controls behind the DPDP checklist: retention, purge, patient
 * erasure and the startup checks for encryption in transit. Policy values
 * are business/legal decisions; the defaults seeded by 007 are placeholders.
 */
@Injectable()
export class DataProtectionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DataProtectionService.name);
  private readonly purgers = new Map<string, Purger>();
  private timer: NodeJS.Timeout | null = null;
  private firstRun: NodeJS.Timeout | null = null;
  /** Lets Phase 8 wrap the daily run in a distributed lock. */
  private runGuard: (task: () => Promise<void>) => Promise<void> = (task) => task();

  constructor(
    @InjectRepository(DataRetentionPolicyEntity) private readonly policies: Repository<DataRetentionPolicyEntity>,
    @InjectRepository(PatientEntity) private readonly patients: Repository<PatientEntity>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    this.registerPurger('transcripts', (cutoff) =>
      this.batched('DELETE TOP (@0) FROM ConversationMessages WHERE CreatedAt < @1', cutoff),
    );
    // Call rows are kept for statistics; only the caller's number is reduced to its last 4 digits.
    this.registerPurger('call_sessions', (cutoff) =>
      this.batched(
        "UPDATE TOP (@0) CallSessions SET FromNumber = CONCAT('******', RIGHT(FromNumber, 4)) WHERE StartedAt < @1 AND FromNumber IS NOT NULL AND FromNumber NOT LIKE '*%'",
        cutoff,
      ),
    );
    this.registerPurger('audit_logs', (cutoff) => this.audit.purgeOlderThan(cutoff));

    this.checkEncryptionInTransit();

    if ((process.env.DATA_RETENTION_ENABLED || 'true').trim().toLowerCase() !== 'false') {
      this.firstRun = setTimeout(() => void this.runScheduled(), 10 * 60_000);
      this.timer = setInterval(() => void this.runScheduled(), DAY_MS);
      this.firstRun.unref?.();
      this.timer.unref?.();
    }
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.firstRun) clearTimeout(this.firstRun);
  }

  registerPurger(dataType: string, purger: Purger): void {
    this.purgers.set(dataType, purger);
  }

  useRunGuard(guard: (task: () => Promise<void>) => Promise<void>): void {
    this.runGuard = guard;
  }

  async listPolicies(): Promise<Array<DataRetentionPolicyEntity & { automated: boolean }>> {
    const rows = await this.policies.find({ order: { dataType: 'ASC' } });
    return rows.map((row) => ({ ...row, automated: this.purgers.has(row.dataType) }));
  }

  async updatePolicy(dataType: string, retentionDays: number | null, actorEmail: string): Promise<DataRetentionPolicyEntity> {
    const row = await this.policies.findOne({ where: { dataType } });
    if (!row) throw new NotFoundException(`Unknown data type ${dataType}.`);
    if (retentionDays !== null && (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 36500)) {
      throw new BadRequestException('retentionDays must be a whole number of days between 1 and 36500, or null to keep.');
    }
    if (dataType === 'audit_logs' && retentionDays !== null && retentionDays < 365) {
      throw new BadRequestException('Audit logs must be kept for at least 365 days.');
    }
    const previous = row.retentionDays;
    row.retentionDays = retentionDays;
    row.updatedAt = new Date();
    row.updatedBy = actorEmail.slice(0, 120);
    await this.policies.save(row);
    this.audit.record({
      action: 'data_protection.retention_changed',
      resourceType: 'retention_policy',
      resourceId: dataType,
      category: 'admin',
      metadata: { previous, retentionDays },
    });
    return row;
  }

  /** Apply every policy that has a purger. Returns rows affected per data type. */
  async runRetention(now = new Date()): Promise<Record<string, number | string>> {
    const results: Record<string, number | string> = {};
    for (const policy of await this.policies.find()) {
      const purger = this.purgers.get(policy.dataType);
      if (!purger || policy.retentionDays === null) continue;
      const cutoff = new Date(now.getTime() - policy.retentionDays * DAY_MS);
      try {
        results[policy.dataType] = await purger(cutoff);
      } catch (error) {
        results[policy.dataType] = `failed: ${String((error as Error)?.message || error).slice(0, 120)}`;
        this.logger.error(`Retention purge for ${policy.dataType} failed: ${String(error)}`);
      }
    }
    this.audit.record({
      action: 'data_protection.retention_run',
      resourceType: 'retention_policy',
      resourceId: 'all',
      category: 'admin',
      actor: { type: 'system', id: 'retention' },
      metadata: results,
    });
    return results;
  }

  private async runScheduled(): Promise<void> {
    await this.runGuard(async () => {
      const results = await this.runRetention();
      this.logger.log(`Retention run: ${JSON.stringify(results)}`);
    }).catch((error) => this.logger.error(`Scheduled retention failed: ${String(error)}`));
  }

  /* ───────────────────────────── patient erasure ───────────────────────────── */

  async requestErasure(patientId: string, reason: string): Promise<{ requestedAt: Date }> {
    const patient = await this.findPatient(patientId);
    const requestedAt = new Date();
    await this.dataSource.query('UPDATE dbo.Patients SET ErasureRequestedAt = @0 WHERE PatientId = @1', [requestedAt, patient.patientId]);
    this.audit.record({
      action: 'data_protection.erasure_requested',
      resourceType: 'patient',
      resourceId: patient.patientId,
      category: 'data_change',
      metadata: { reason: reason.slice(0, 200) },
    });
    return { requestedAt };
  }

  /**
   * Anonymise a patient's identity in the IVR system. Appointment and billing
   * rows stay (the hospital may be legally required to keep them) but no
   * longer point to a named, reachable person; the patient's IVR transcripts
   * are deleted. Requires the patient code as confirmation.
   */
  async erasePatient(patientId: string, confirmPatientCode: string): Promise<{ transcriptsDeleted: number }> {
    const patient = await this.findPatient(patientId);
    if (!confirmPatientCode || confirmPatientCode.trim().toUpperCase() !== String(patient.patientCode).toUpperCase()) {
      throw new BadRequestException('Type the patient code exactly to confirm erasure.');
    }
    const phoneDigits = String(patient.phoneNumber || '').replace(/\D/g, '').slice(-10);

    let transcriptsDeleted = 0;
    await this.dataSource.transaction(async (manager) => {
      if (phoneDigits.length === 10) {
        const result = await manager.query(
          `DELETE m FROM ConversationMessages m
             JOIN Conversations c ON c.ConversationId = m.ConversationId
            WHERE c.CustomerIdentifier LIKE @0;
           SELECT @@ROWCOUNT AS deleted;`,
          [`%${phoneDigits}`],
        );
        transcriptsDeleted = Number(result?.[0]?.deleted ?? 0);
        await manager.query("UPDATE Conversations SET CustomerIdentifier = 'erased' WHERE CustomerIdentifier LIKE @0", [`%${phoneDigits}`]);
        await manager.query("UPDATE CallSessions SET FromNumber = 'erased' WHERE FromNumber LIKE @0", [`%${phoneDigits}`]);
      }
      await manager.query(
        `UPDATE dbo.Patients
            SET FullName = 'Erased patient', PhoneNumber = @0, Email = NULL, DateOfBirth = NULL,
                AddressLine = NULL, EmergencyContact = NULL, Gender = NULL,
                ErasureRequestedAt = COALESCE(ErasureRequestedAt, SYSUTCDATETIME()), UpdatedAt = SYSUTCDATETIME()
          WHERE PatientId = @1`,
        [`ERASED-${String(patient.patientId).slice(0, 8)}`, patient.patientId],
      );
    });

    this.audit.record({
      action: 'data_protection.patient_erased',
      resourceType: 'patient',
      resourceId: patient.patientId,
      category: 'data_change',
      metadata: { patientCode: maskIdentifier(patient.patientCode), transcriptsDeleted },
    });
    return { transcriptsDeleted };
  }

  private async findPatient(patientId: string): Promise<PatientEntity> {
    const patient = await this.patients.findOne({ where: { patientId } });
    if (!patient) throw new NotFoundException('Patient not found.');
    return patient;
  }

  /** Repeats a `TOP (@0) … @1` statement until it affects fewer rows than a batch. */
  private async batched(sql: string, cutoff: Date): Promise<number> {
    let total = 0;
    for (let round = 0; round < 500; round += 1) {
      const result = await this.dataSource.query(`${sql}; SELECT @@ROWCOUNT AS affected;`, [BATCH, cutoff]);
      const affected = Number(result?.[0]?.affected ?? 0);
      total += affected;
      if (affected < BATCH) break;
    }
    return total;
  }

  private checkEncryptionInTransit(): void {
    const production = (process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
    const encrypt = ['true', 'yes', '1'].includes(String(process.env.MSSQL_ENCRYPT || '').trim().toLowerCase()) ||
      /encrypt\s*=\s*(yes|true)/i.test(process.env.MSSQL_CONN_STR || '');
    if (production && !encrypt) {
      this.logger.error('MSSQL_ENCRYPT is off in production: database traffic is not encrypted in transit. Set MSSQL_ENCRYPT=true.');
    }
    const base = (process.env.PUBLIC_BASE_URL || '').trim();
    if (production && base && !base.startsWith('https://')) {
      this.logger.error('PUBLIC_BASE_URL is not https: Twilio webhooks and the admin app would travel unencrypted.');
    }
  }
}
