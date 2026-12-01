import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

/** AuditLogs (001_initial_schema.sql + 007_audit_data_protection.sql). */
@Entity({ name: 'AuditLogs' })
export class AuditLogEntity {
  @PrimaryGeneratedColumn('uuid', { name: 'AuditId' })
  auditId!: string;

  /** user | system | caller | anonymous | provider */
  @Column({ name: 'ActorType', type: 'nvarchar', length: 40 })
  actorType!: string;

  @Column({ name: 'ActorId', type: 'nvarchar', length: 120 })
  actorId!: string;

  @Column({ name: 'ActorRole', type: 'nvarchar', length: 40, nullable: true })
  actorRole!: string | null;

  @Column({ name: 'ActionName', type: 'nvarchar', length: 120 })
  actionName!: string;

  @Column({ name: 'EntityType', type: 'nvarchar', length: 80 })
  entityType!: string;

  @Column({ name: 'EntityId', type: 'nvarchar', length: 120 })
  entityId!: string;

  /** success | failure | denied */
  @Column({ name: 'Outcome', type: 'nvarchar', length: 20, default: 'success' })
  outcome!: string;

  /** auth | data_access | data_change | admin | security | call */
  @Column({ name: 'Category', type: 'nvarchar', length: 40, default: 'data_access' })
  category!: string;

  @Column({ name: 'CorrelationId', type: 'nvarchar', length: 100, nullable: true })
  correlationId!: string | null;

  @Column({ name: 'SourceIp', type: 'nvarchar', length: 64, nullable: true })
  sourceIp!: string | null;

  @Column({ name: 'UserAgent', type: 'nvarchar', length: 255, nullable: true })
  userAgent!: string | null;

  /** Masked metadata only — never raw patient data. */
  @Column({ name: 'PayloadJson', type: 'nvarchar', nullable: true })
  payloadJson!: string | null;

  @Column({ name: 'CreatedAt', type: 'datetime2' })
  createdAt!: Date;
}
