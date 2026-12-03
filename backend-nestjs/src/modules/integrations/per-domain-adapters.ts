import { Logger } from '@nestjs/common';
import type { HttpConnection, IntegrationsService } from './integrations.service';

/** Gives each domain its own adapter (HMS for a hospital, CBS for a bank). */
export interface AdapterDirectory<T> {
  forDomain(domainId: string | null | undefined): Promise<T>;
}

/**
 * Builds and caches one adapter per domain from its connection setting:
 *
 *   - the domain's own HTTP connection → that client's system;
 *   - the domain set to built-in → this platform's tables / mock;
 *   - no setting → the deployment default (.env), else built-in.
 *
 * Built-in adapters are bound to the domain, so one hospital never reads
 * another hospital's doctors, patients or bookings. A saved change replaces
 * the cached adapter at once (IntegrationsService.onChange) and on other
 * instances within the settings cache time (30 s).
 */
export abstract class PerDomainAdapters<T> implements AdapterDirectory<T> {
  protected readonly logger = new Logger(this.constructor.name);
  private readonly adapters = new Map<string, { adapter: T; version: string }>();

  constructor(protected readonly integrations?: IntegrationsService) {
    integrations?.onChange((domainId) => this.adapters.delete(domainId.toLowerCase()));
  }

  /** The adapter of the deployment default, for a domain without its own setting (null = no domain: health checks). */
  protected abstract defaultAdapter(domainId: string | null): T;
  /** This platform's own data for one domain. */
  protected abstract builtinAdapter(domainId: string): T;
  /** The client's system over HTTPS; null when the configuration cannot be used. */
  protected abstract httpAdapter(config: HttpConnection, domainId: string): T | null;

  async forDomain(domainId: string | null | undefined): Promise<T> {
    if (!domainId) return this.defaultAdapter(null);
    const key = domainId.toLowerCase();
    const connection = this.integrations ? await this.integrations.connectionFor(domainId) : null;
    const version = connection ? `${connection.provider}:${connection.version}` : 'default';
    const cached = this.adapters.get(key);
    if (cached && cached.version === version) return cached.adapter;

    let adapter: T;
    if (connection?.provider === 'http') {
      const http = this.httpAdapter(connection.config, domainId);
      if (!http) this.logger.error(`Domain ${domainId}: its connection settings cannot be used; serving built-in data until they are fixed.`);
      adapter = http ?? this.builtinAdapter(domainId);
    } else if (connection?.provider === 'builtin') {
      adapter = this.builtinAdapter(domainId);
    } else {
      adapter = this.defaultAdapter(domainId);
    }
    this.adapters.set(key, { adapter, version });
    return adapter;
  }
}

/** Tests and simple callers may pass one adapter: every domain then uses it. */
export function asDirectory<T extends object>(source: T | AdapterDirectory<T>): AdapterDirectory<T> {
  if (typeof (source as AdapterDirectory<T>).forDomain === 'function') return source as AdapterDirectory<T>;
  return { forDomain: async () => source as T };
}
