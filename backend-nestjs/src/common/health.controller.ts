import { ArgumentsHost, Catch, Controller, Get, HttpException, Inject, Res } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Response } from 'express';
import { DataSource } from 'typeorm';
import { Public, RequirePermissions } from '../modules/auth/auth.decorators';
import { RedisService } from './redis.service';
import { TelemetryService } from './telemetry';
import { HMS_ADAPTER, HmsAdapter } from '../modules/hospital/hms/hms.types';
import { isRealtimeConfigured } from '../modules/realtime/azure-realtime';

type Check = { ok: boolean; critical: boolean; latencyMs?: number; detail?: string };

async function timed(task: () => Promise<unknown>, timeoutMs = 3000): Promise<{ ok: boolean; latencyMs: number; detail?: string }> {
  const started = Date.now();
  try {
    await Promise.race([task(), new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout after ${timeoutMs} ms`)), timeoutMs))]);
    return { ok: true, latencyMs: Date.now() - started };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - started, detail: String((error as Error)?.message || error).slice(0, 200) };
  }
}

/**
 * Liveness stays at GET /api/health (process up). Readiness checks the
 * dependencies a call needs; it returns 503 when a critical one is down so a
 * load balancer stops sending traffic to this instance.
 */
@Controller('health')
export class HealthController {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly redis: RedisService,
    private readonly telemetry: TelemetryService,
    @Inject(HMS_ADAPTER) private readonly hms: HmsAdapter,
  ) {}

  @Public()
  @Get('ready')
  async ready(@Res({ passthrough: true }) response: Response) {
    const [database, redis, hms] = await Promise.all([
      timed(() => this.dataSource.query('SELECT 1 AS ok')),
      this.redis.ping(),
      timed(async () => {
        const health = await this.hms.health();
        if (!health.ok) throw new Error(health.detail || 'HMS not healthy');
      }, 5000),
    ]);
    const checks: Record<string, Check> = {
      database: { ...database, critical: true },
      // Redis is critical only when configured (multi-instance deployments).
      redis: { ...redis, critical: this.redis.configured },
      hms: { ...hms, critical: false },
      azureRealtime: { ok: isRealtimeConfigured(), critical: false, detail: isRealtimeConfigured() ? undefined : 'not configured: calls get the keypad menu' },
      twilio: { ok: Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN), critical: false },
      emergencyRouting: {
        ok: Boolean((process.env.TELEPHONY_EMERGENCY_NUMBER || process.env.TELEPHONY_FALLBACK_AGENT_NUMBER || '').trim()),
        critical: false,
        detail: 'TELEPHONY_EMERGENCY_NUMBER or TELEPHONY_FALLBACK_AGENT_NUMBER',
      },
    };
    const ready = Object.values(checks).every((check) => check.ok || !check.critical);
    response.status(ready ? 200 : 503);
    return {
      status: ready ? 'ready' : 'not_ready',
      activeCalls: this.telemetry.gaugeValue('calls.active'),
      checks,
      timestamp: new Date().toISOString(),
    };
  }
}

/** In-process counters (works without Application Insights). */
@Controller('metrics')
export class MetricsController {
  constructor(private readonly telemetry: TelemetryService) {}

  @Get()
  @RequirePermissions('audit:read')
  metrics() {
    return this.telemetry.snapshot();
  }
}

/** Unexpected errors (5xx) are reported to telemetry, then handled as before. */
@Catch()
export class TelemetryExceptionFilter extends BaseExceptionFilter {
  constructor(
    applicationRef: any,
    private readonly telemetry: TelemetryService,
  ) {
    super(applicationRef);
  }

  catch(exception: unknown, host: ArgumentsHost) {
    const status = exception instanceof HttpException ? exception.getStatus() : 500;
    if (status >= 500) {
      const request = host.getType() === 'http' ? host.switchToHttp().getRequest() : null;
      this.telemetry.exception(exception, { route: request ? `${request.method} ${request.route?.path ?? request.path}` : host.getType(), status });
    }
    super.catch(exception, host);
  }
}
