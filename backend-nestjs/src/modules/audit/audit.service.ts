import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, FindOptionsWhere, LessThan, Repository, In } from 'typeorm';
import { AuditLogEntity } from './audit-log.entity';
import { currentContext } from '../../common/request-context';
import { sanitizeMetadata } from '../../common/masking';

export type AuditOutcome = 'success' | 'failure' | 'denied';
export type AuditCategory = 'auth' | 'data_access' | 'data_change' | 'admin' | 'security' | 'call';

export type AuditActor =
  | { type: 'user'; id: string; role?: string | null }
  | { type: 'system' | 'caller' | 'anonymous' | 'provider'; id?: string; role?: string | null };

export type AuditEvent = {
  action: string;
  resourceType: string;
  resourceId?: string | null;
  outcome?: AuditOutcome;
  category?: AuditCategory;
  /** Defaults to the user on the current request context, else system. */
  actor?: AuditActor;
  /** Sanitised before storage: secrets dropped, phones/emails/free text masked. */
  metadata?: Record<string, unknown>;
};

export type AuditQuery = {
  from?: Date;
  to?: Date;
  actorId?: string;
  /** Only actions by these staff users (a domain's people). */
  actorIds?: string[];
  action?: string;
  resourceType?: string;
  resourceId?: string;
  outcome?: AuditOutcome;
  category?: AuditCategory;
  limit?: number;
  offset?: number;
};

/**
 * Append-only audit trail of who touched what.
 *
 * `record` never throws and never blocks the request on the database: an
 * audit write failure is logged as an error (it is a monitored condition),
 * but a patient's booking does not fail because the audit insert did.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);
  private pending = new Set<Promise<unknown>>();

  constructor(
    @InjectRepository(AuditLogEntity)
    private readonly repository: Repository<AuditLogEntity>,
  ) {}

  record(event: AuditEvent): void {
    const write = this.write(event)
      .catch((error) => this.logger.error(`Audit write failed for ${event.action}: ${String(error)}`))
      .finally(() => this.pending.delete(write));
    this.pending.add(write);
  }

  /** Await outstanding writes (tests, graceful shutdown). */
  async flush(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  private async write(event: AuditEvent): Promise<void> {
    const context = currentContext();
    const actor: AuditActor =
      event.actor ??
      (context?.userId ? { type: 'user', id: context.userId, role: context.role } : { type: 'system', id: 'system' });

    const metadata = event.metadata ? sanitizeMetadata(event.metadata) : undefined;
    const payload = metadata ? JSON.stringify(metadata).slice(0, 4000) : null;

    const entity = this.repository.create({
      actorType: actor.type,
      actorId: String(actor.id || actor.type).slice(0, 120),
      actorRole: actor.role ?? null,
      actionName: event.action.slice(0, 120),
      entityType: event.resourceType.slice(0, 80),
      entityId: String(event.resourceId ?? '-').slice(0, 120),
      outcome: event.outcome ?? 'success',
      category: event.category ?? 'data_access',
      correlationId: context?.correlationId ?? null,
      sourceIp: context?.ip ?? null,
      userAgent: context?.userAgent ?? null,
      payloadJson: payload,
      createdAt: new Date(),
    });
    await this.repository.save(entity);
  }

  async search(query: AuditQuery): Promise<{ items: AuditLogEntity[]; total: number }> {
    const where: FindOptionsWhere<AuditLogEntity> = {};
    if (query.actorIds) {
      const allowed = query.actorIds.map((id) => id.toLowerCase());
      const wanted = query.actorId ? allowed.filter((id) => id === query.actorId!.toLowerCase()) : allowed;
      // In([]) is invalid SQL; an id that cannot exist matches nothing.
      where.actorId = In(wanted.length ? wanted : ['00000000-0000-0000-0000-000000000000']);
    } else if (query.actorId) where.actorId = query.actorId;
    if (query.action) where.actionName = query.action;
    if (query.resourceType) where.entityType = query.resourceType;
    if (query.resourceId) where.entityId = query.resourceId;
    if (query.outcome) where.outcome = query.outcome;
    if (query.category) where.category = query.category;
    if (query.from || query.to) {
      where.createdAt = Between(query.from ?? new Date(0), query.to ?? new Date());
    }
    const [items, total] = await this.repository.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      take: Math.min(Math.max(query.limit ?? 50, 1), 200),
      skip: Math.max(query.offset ?? 0, 0),
    });
    return { items, total };
  }

  /** Retention purge; returns rows deleted. */
  async purgeOlderThan(cutoff: Date): Promise<number> {
    const result = await this.repository.delete({ createdAt: LessThan(cutoff) });
    return result.affected ?? 0;
  }
}
