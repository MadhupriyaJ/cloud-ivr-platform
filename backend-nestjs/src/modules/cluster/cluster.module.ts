import { Injectable, Logger, Module, OnModuleInit } from '@nestjs/common';
import { RedisService } from '../../common/redis.service';
import { RateLimiterService } from '../../common/rate-limiter';
import { AuthService } from '../auth/auth.service';
import { EscalationEventsService } from '../escalations/escalation-events.service';
import { EscalationsService } from '../escalations/escalations.service';
import { EscalationsModule } from '../escalations/escalations.module';
import { DataProtectionService } from '../data-protection/data-protection.service';
import { DataProtectionModule } from '../data-protection/data-protection.module';
import { RemindersService } from '../hospital/reminders.service';
import { HospitalModule } from '../hospital/hospital.module';
import { EscalationEventsModule } from '../escalations/escalation-events.module';

/**
 * Connects the services that need cross-instance coordination to Redis.
 * With REDIS_URL unset every hook keeps its single-instance default, and
 * while Redis is down RedisService falls back per call — nothing here can
 * stop the backend from taking calls.
 */
@Injectable()
export class ClusterCoordinator implements OnModuleInit {
  private readonly logger = new Logger(ClusterCoordinator.name);

  constructor(
    private readonly redis: RedisService,
    private readonly rateLimiter: RateLimiterService,
    private readonly auth: AuthService,
    private readonly events: EscalationEventsService,
    private readonly escalations: EscalationsService,
    private readonly dataProtection: DataProtectionService,
    private readonly reminders: RemindersService,
  ) {}

  onModuleInit(): void {
    if (!this.redis.configured) return;

    this.rateLimiter.useStore(this.redis.rateLimitStore());
    this.auth.useNonceStore((nonce, ttlMs) => this.redis.setOnce(nonce, ttlMs));
    this.events.useBroker({
      publish: (message) => this.redis.publish('agent-desk', JSON.stringify({ origin: this.redis.instanceId, message })),
      onMessage: (handler) =>
        this.redis.subscribe('agent-desk', (raw) => {
          try {
            const envelope = JSON.parse(raw);
            if (envelope.origin !== this.redis.instanceId) handler(envelope.message);
          } catch {
            // ignore
          }
        }),
    });
    this.escalations.useLock((name, task) => this.redis.withLock(name, 20_000, task));
    // Daily retention and the reminder sweep run on one instance at a time.
    this.dataProtection.useRunGuard(async (task) => void (await this.redis.withLock('retention', 30 * 60_000, task)));
    this.reminders.useRunGuard(async (task) => void (await this.redis.withLock('reminders', 4 * 60_000, task)));
    this.logger.log(`Cluster coordination via Redis enabled (instance ${this.redis.instanceId.slice(0, 8)}).`);
  }
}

@Module({
  imports: [EscalationEventsModule, EscalationsModule, DataProtectionModule, HospitalModule],
  providers: [ClusterCoordinator],
})
export class ClusterModule {}
