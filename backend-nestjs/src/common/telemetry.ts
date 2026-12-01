import { Global, Injectable, LoggerService, Module } from '@nestjs/common';
import { currentContext } from './request-context';

/**
 * Telemetry: Azure Application Insights when
 * APPLICATIONINSIGHTS_CONNECTION_STRING is set, plus in-process counters that
 * always work (they back /api/health/ready and /api/metrics).
 *
 * `startTelemetry()` must run before Nest and the database driver are
 * loaded (first line of main.ts) so incoming requests, outgoing HTTP and SQL
 * calls are traced automatically.
 */

let client: any = null;

export function startTelemetry(): boolean {
  const connectionString = (process.env.APPLICATIONINSIGHTS_CONNECTION_STRING || '').trim();
  if (!connectionString || client) return Boolean(client);
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const appInsights = require('applicationinsights');
    appInsights
      .setup(connectionString)
      .setAutoCollectRequests(true)
      .setAutoCollectDependencies(true)
      .setAutoCollectExceptions(true)
      .setAutoCollectPerformance(true, false)
      .setAutoCollectConsole(true, false)
      .setSendLiveMetrics(false)
      .start();
    client = appInsights.defaultClient;
    client.context.tags[client.context.keys.cloudRole] = (process.env.APP_ROLE_NAME || 'cloud-ivr-backend').trim();
    return true;
  } catch (error) {
    // Monitoring must never stop the IVR from starting.
    console.error(`Application Insights could not start: ${String(error)}`);
    client = null;
    return false;
  }
}

type Counter = { count: number; sum: number; min: number; max: number };

@Injectable()
export class TelemetryService {
  private readonly counters = new Map<string, Counter>();
  private readonly gauges = new Map<string, number>();
  private readonly startedAt = Date.now();

  get appInsightsEnabled(): boolean {
    return Boolean(client);
  }

  /** A measured value (latency, duration). */
  metric(name: string, value: number, properties?: Record<string, string | number | boolean | undefined>): void {
    if (!Number.isFinite(value)) return;
    const counter = this.counters.get(name) ?? { count: 0, sum: 0, min: Infinity, max: -Infinity };
    counter.count += 1;
    counter.sum += value;
    counter.min = Math.min(counter.min, value);
    counter.max = Math.max(counter.max, value);
    this.counters.set(name, counter);
    client?.trackMetric({ name, value, properties: this.props(properties) });
  }

  /** Something happened (incoming call, booking, escalation, failure). */
  event(name: string, properties?: Record<string, string | number | boolean | undefined>): void {
    this.metric(name, 1, properties);
    client?.trackEvent({ name, properties: this.props(properties) });
  }

  gauge(name: string, delta: number): number {
    const value = Math.max(0, (this.gauges.get(name) ?? 0) + delta);
    this.gauges.set(name, value);
    client?.trackMetric({ name, value });
    return value;
  }

  gaugeValue(name: string): number {
    return this.gauges.get(name) ?? 0;
  }

  exception(error: unknown, properties?: Record<string, string | number | boolean | undefined>): void {
    this.metric('errors', 1, properties);
    client?.trackException({ exception: error instanceof Error ? error : new Error(String(error)), properties: this.props(properties) });
  }

  /** Time an async dependency call and record duration + success. */
  async measure<T>(name: string, task: () => Promise<T>, properties?: Record<string, string | number | boolean | undefined>): Promise<T> {
    const started = Date.now();
    try {
      const result = await task();
      this.metric(`${name}.duration_ms`, Date.now() - started, { ...properties, ok: true });
      return result;
    } catch (error) {
      this.metric(`${name}.duration_ms`, Date.now() - started, { ...properties, ok: false });
      this.event(`${name}.failure`, properties);
      throw error;
    }
  }

  snapshot(): { uptimeSeconds: number; appInsights: boolean; gauges: Record<string, number>; metrics: Record<string, { count: number; avg: number; min: number; max: number }> } {
    const metrics: Record<string, { count: number; avg: number; min: number; max: number }> = {};
    for (const [name, counter] of this.counters) {
      metrics[name] = {
        count: counter.count,
        avg: Math.round((counter.sum / counter.count) * 10) / 10,
        min: counter.min,
        max: counter.max,
      };
    }
    return {
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
      appInsights: this.appInsightsEnabled,
      gauges: Object.fromEntries(this.gauges),
      metrics,
    };
  }

  private props(properties?: Record<string, string | number | boolean | undefined>): Record<string, string> {
    const context = currentContext();
    const output: Record<string, string> = {};
    if (context?.correlationId) output.correlationId = context.correlationId;
    if (context?.callSid) output.callSid = context.callSid;
    for (const [key, value] of Object.entries(properties ?? {})) if (value !== undefined) output[key] = String(value);
    return output;
  }
}

@Global()
@Module({ providers: [TelemetryService], exports: [TelemetryService] })
export class TelemetryModule {}

/* ───────────────────────────── structured logs ───────────────────────────── */

const E164 = /\+\d{10,15}\b/g;
const INDIAN_MOBILE = /(?<![\w-])[6-9]\d{9}(?![\w-])/g;

function maskLogText(text: string): string {
  return text
    .replace(E164, (match) => `${match.slice(0, 3)}******${match.slice(-4)}`)
    .replace(INDIAN_MOBILE, (match) => `******${match.slice(-4)}`);
}

/**
 * One JSON object per line (LOG_FORMAT=json, the default in production):
 * time, level, context, message, correlation id and call id when known.
 * Phone numbers that slipped into a message are masked.
 */
export class JsonLogger implements LoggerService {
  log(message: unknown, ...rest: unknown[]) {
    this.write('info', message, rest);
  }
  error(message: unknown, ...rest: unknown[]) {
    this.write('error', message, rest);
  }
  warn(message: unknown, ...rest: unknown[]) {
    this.write('warn', message, rest);
  }
  debug(message: unknown, ...rest: unknown[]) {
    if ((process.env.LOG_LEVEL || '').toLowerCase() === 'debug') this.write('debug', message, rest);
  }
  verbose(message: unknown, ...rest: unknown[]) {
    if ((process.env.LOG_LEVEL || '').toLowerCase() === 'debug') this.write('verbose', message, rest);
  }

  private write(level: string, message: unknown, rest: unknown[]) {
    const context = typeof rest[rest.length - 1] === 'string' ? (rest[rest.length - 1] as string) : undefined;
    const stack = level === 'error' && typeof rest[0] === 'string' && rest.length > 1 ? rest[0] : undefined;
    const request = currentContext();
    const line: Record<string, unknown> = {
      time: new Date().toISOString(),
      level,
      context,
      msg: maskLogText(typeof message === 'string' ? message : JSON.stringify(message)),
    };
    if (request?.correlationId) line.correlationId = request.correlationId;
    if (request?.callSid) line.callSid = request.callSid;
    if (request?.userId) line.userId = request.userId;
    if (stack) line.stack = stack;
    const out = JSON.stringify(line);
    if (level === 'error' || level === 'warn') process.stderr.write(`${out}\n`);
    else process.stdout.write(`${out}\n`);
  }
}

export function useJsonLogs(): boolean {
  const format = (process.env.LOG_FORMAT || '').trim().toLowerCase();
  if (format) return format === 'json';
  return (process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
}

/** Exposed for tests. */
export const __maskLogText = maskLogText;
