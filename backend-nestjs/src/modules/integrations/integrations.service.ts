import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { DomainIntegrationEntity } from './domain-integration.entity';
import { decryptSecrets, encryptSecrets, IntegrationSecrets, IntegrationSecretsKeyMissing } from './integration-secrets';
import { DomainEntity } from '../domains/domain.entity';
import { AuditService } from '../audit/audit.service';
import { industryOf } from '../auth/permissions';
import { isProduction } from '../auth/auth-crypto';

/**
 * Per-domain connections to the client's own system: each hospital its HMS,
 * each bank its core banking system. The HMS and CBS adapter directories ask
 * this service which connection a domain uses:
 *
 *   1. the domain's own row (this table), set by the super admin in the UI;
 *   2. otherwise the deployment default from .env (HMS_* / CBS_*);
 *   3. otherwise the built-in database (hospital) or mock bank.
 */

/** Same shape as HttpHmsConfig / HttpCbsConfig, so either adapter takes it. */
export type HttpConnection = {
  baseUrl: string;
  authType: 'api_key' | 'bearer' | 'oauth2';
  apiKey?: string;
  apiKeyHeader?: string;
  bearerToken?: string;
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  timeoutMs: number;
  retries: number;
};

/** A domain's own setting. `version` changes on every save, so cached adapters are rebuilt. */
export type DomainConnection =
  | { provider: 'http'; config: HttpConnection; version: string }
  | { provider: 'builtin'; version: string };

/** What the API shows: never the secrets themselves. */
export type IntegrationSummary = {
  domainId: string;
  domainCode: string;
  displayName: string;
  organizationName: string;
  industry: string | null;
  /** 'domain' = its own setting; 'default' = .env / built-in. */
  source: 'domain' | 'default';
  provider: 'http' | 'builtin' | null;
  baseUrl: string | null;
  authType: string | null;
  apiKeyHeader: string | null;
  tokenUrl: string | null;
  clientId: string | null;
  scope: string | null;
  timeoutMs: number | null;
  retries: number | null;
  hasApiKey: boolean;
  hasBearerToken: boolean;
  hasClientSecret: boolean;
  updatedAt: Date | null;
  updatedBy: string | null;
};

export class SaveIntegrationDto {
  @IsIn(['http', 'builtin'])
  provider!: 'http' | 'builtin';

  @IsOptional() @IsString() @MaxLength(500) baseUrl?: string;
  @IsOptional() @IsIn(['api_key', 'bearer', 'oauth2']) authType?: 'api_key' | 'bearer' | 'oauth2';
  @IsOptional() @IsString() @MaxLength(80) apiKeyHeader?: string;
  @IsOptional() @IsString() @MaxLength(500) tokenUrl?: string;
  @IsOptional() @IsString() @MaxLength(200) clientId?: string;
  @IsOptional() @IsString() @MaxLength(200) scope?: string;
  @IsOptional() @IsInt() @Min(500) @Max(60000) timeoutMs?: number;
  @IsOptional() @IsInt() @Min(0) @Max(5) retries?: number;

  /** Secrets: left out = keep the stored one; empty string = remove it. */
  @IsOptional() @IsString() @MaxLength(4000) apiKey?: string;
  @IsOptional() @IsString() @MaxLength(4000) bearerToken?: string;
  @IsOptional() @IsString() @MaxLength(4000) clientSecret?: string;
}

const CACHE_MS = 30_000;

/** Problems with an HTTP connection; empty when it can be used. */
export function connectionProblems(config: HttpConnection): string[] {
  const problems: string[] = [];
  let url: URL | null = null;
  try {
    url = new URL(config.baseUrl);
  } catch {
    problems.push('Base URL is not a valid URL.');
  }
  const local = url && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url && url.protocol !== 'https:' && !(local && !isProduction())) problems.push('Base URL must start with https://.');
  if (config.authType === 'api_key' && !config.apiKey) problems.push('An API key is required for API key authentication.');
  if (config.authType === 'bearer' && !config.bearerToken) problems.push('A bearer token is required for bearer authentication.');
  if (config.authType === 'oauth2' && !(config.tokenUrl && config.clientId && config.clientSecret)) {
    problems.push('Token URL, client ID and client secret are required for OAuth2.');
  }
  return problems;
}

@Injectable()
export class IntegrationsService {
  private readonly logger = new Logger(IntegrationsService.name);
  private readonly cache = new Map<string, { value: DomainConnection | null; expiresAt: number }>();
  private readonly listeners: Array<(domainId: string) => void> = [];

  constructor(
    @InjectRepository(DomainIntegrationEntity) private readonly rows: Repository<DomainIntegrationEntity>,
    @InjectRepository(DomainEntity) private readonly domains: Repository<DomainEntity>,
    private readonly audit: AuditService,
  ) {}

  /** Called after a domain's connection changes (the adapter directories drop their cached adapter). */
  onChange(listener: (domainId: string) => void): void {
    this.listeners.push(listener);
  }

  /** The domain's own connection, or null to use the deployment default. Cached 30 s. */
  async connectionFor(domainId: string): Promise<DomainConnection | null> {
    const key = domainId.toLowerCase();
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const row = await this.rows.findOne({ where: { domainId } }).catch((error) => {
      // Before 015_domain_data.sql the table does not exist: everyone uses the default.
      this.logger.warn(`Integration settings unavailable (${String(error?.message || error).slice(0, 120)}); using defaults.`);
      return null;
    });
    const value = row ? this.toConnection(row) : null;
    this.cache.set(key, { value, expiresAt: Date.now() + CACHE_MS });
    return value;
  }

  async list(): Promise<IntegrationSummary[]> {
    const [domains, rows] = await Promise.all([this.domains.find({ order: { displayName: 'ASC' } }), this.rows.find().catch(() => [])]);
    const byDomain = new Map(rows.map((row) => [row.domainId.toLowerCase(), row]));
    return domains.map((domain) => this.summary(domain, byDomain.get(domain.domainId.toLowerCase()) ?? null));
  }

  async get(domainId: string): Promise<IntegrationSummary> {
    const domain = await this.domainOrFail(domainId);
    return this.summary(domain, await this.rows.findOne({ where: { domainId: domain.domainId } }));
  }

  async save(domainId: string, input: SaveIntegrationDto, actor: string): Promise<IntegrationSummary> {
    const domain = await this.domainOrFail(domainId);
    const existing = await this.rows.findOne({ where: { domainId: domain.domainId } });
    let stored: IntegrationSecrets = {};
    try {
      stored = existing ? decryptSecrets(existing.secretsCiphertext) : {};
    } catch {
      // Unreadable (key changed): the admin has to enter the secrets again.
      stored = {};
    }
    const pick = (value: string | undefined, current: string | undefined) => (value === undefined ? current : value.trim() || undefined);
    const secrets: IntegrationSecrets = {
      apiKey: pick(input.apiKey, stored.apiKey),
      bearerToken: pick(input.bearerToken, stored.bearerToken),
      clientSecret: pick(input.clientSecret, stored.clientSecret),
    };

    const row: DomainIntegrationEntity = {
      domainId: domain.domainId,
      provider: input.provider,
      baseUrl: input.baseUrl?.trim().replace(/\/+$/, '') || null,
      authType: input.authType ?? null,
      apiKeyHeader: input.apiKeyHeader?.trim() || null,
      tokenUrl: input.tokenUrl?.trim() || null,
      clientId: input.clientId?.trim() || null,
      scope: input.scope?.trim() || null,
      timeoutMs: input.timeoutMs ?? null,
      retries: input.retries ?? null,
      secretsCiphertext: null,
      updatedAt: new Date(),
      updatedBy: actor.slice(0, 180),
    };

    if (input.provider === 'http') {
      if (!row.baseUrl || !row.authType) throw new BadRequestException('Base URL and authentication type are required.');
      const problems = connectionProblems(this.httpConfig(row, secrets));
      if (problems.length) throw new BadRequestException(problems.join(' '));
      const hasSecrets = Object.values(secrets).some(Boolean);
      try {
        row.secretsCiphertext = hasSecrets ? encryptSecrets(secrets) : null;
      } catch (error) {
        if (error instanceof IntegrationSecretsKeyMissing) throw new BadRequestException(error.message);
        throw error;
      }
    }

    await this.rows.save(row);
    this.changed(domain.domainId);
    this.audit.record({
      action: 'integration.update',
      resourceType: 'domain',
      resourceId: domain.domainId,
      category: 'admin',
      // Which settings changed, never their values.
      metadata: { provider: row.provider, authType: row.authType, host: row.baseUrl ? safeHost(row.baseUrl) : null, secretsChanged: ['apiKey', 'bearerToken', 'clientSecret'].filter((name) => (input as any)[name] !== undefined) },
    });
    return this.summary(domain, row);
  }

  /** Back to the deployment default. */
  async remove(domainId: string): Promise<void> {
    const domain = await this.domainOrFail(domainId);
    await this.rows.delete({ domainId: domain.domainId });
    this.changed(domain.domainId);
    this.audit.record({ action: 'integration.reset', resourceType: 'domain', resourceId: domain.domainId, category: 'admin' });
  }

  private changed(domainId: string): void {
    this.cache.delete(domainId.toLowerCase());
    for (const listener of this.listeners) listener(domainId);
  }

  private toConnection(row: DomainIntegrationEntity): DomainConnection | null {
    const version = `${row.updatedAt?.getTime?.() ?? 0}`;
    if (row.provider !== 'http') return { provider: 'builtin', version };
    try {
      return { provider: 'http', config: this.httpConfig(row, decryptSecrets(row.secretsCiphertext)), version };
    } catch (error) {
      this.logger.error(`Integration secrets of domain ${row.domainId} cannot be read (${String((error as Error)?.message)}); using the default connection.`);
      return null;
    }
  }

  private httpConfig(row: DomainIntegrationEntity, secrets: IntegrationSecrets): HttpConnection {
    return {
      baseUrl: row.baseUrl ?? '',
      authType: (row.authType as HttpConnection['authType']) ?? 'api_key',
      apiKey: secrets.apiKey,
      apiKeyHeader: row.apiKeyHeader ?? 'X-Api-Key',
      bearerToken: secrets.bearerToken,
      tokenUrl: row.tokenUrl ?? undefined,
      clientId: row.clientId ?? undefined,
      clientSecret: secrets.clientSecret,
      scope: row.scope ?? undefined,
      timeoutMs: row.timeoutMs ?? 8000,
      retries: row.retries ?? 2,
    };
  }

  private summary(domain: DomainEntity, row: DomainIntegrationEntity | null): IntegrationSummary {
    let secrets: IntegrationSecrets = {};
    try {
      secrets = row ? decryptSecrets(row.secretsCiphertext) : {};
    } catch {
      secrets = {};
    }
    return {
      domainId: domain.domainId,
      domainCode: domain.domainCode,
      displayName: domain.displayName,
      organizationName: domain.organizationName,
      industry: industryOf(domain.industryType),
      source: row ? 'domain' : 'default',
      provider: (row?.provider as 'http' | 'builtin') ?? null,
      baseUrl: row?.baseUrl ?? null,
      authType: row?.authType ?? null,
      apiKeyHeader: row?.apiKeyHeader ?? null,
      tokenUrl: row?.tokenUrl ?? null,
      clientId: row?.clientId ?? null,
      scope: row?.scope ?? null,
      timeoutMs: row?.timeoutMs ?? null,
      retries: row?.retries ?? null,
      hasApiKey: Boolean(secrets.apiKey),
      hasBearerToken: Boolean(secrets.bearerToken),
      hasClientSecret: Boolean(secrets.clientSecret),
      updatedAt: row?.updatedAt ?? null,
      updatedBy: row?.updatedBy ?? null,
    };
  }

  private async domainOrFail(domainId: string): Promise<DomainEntity> {
    const domain = await this.domains.findOne({ where: { domainId } });
    if (!domain) throw new NotFoundException('Domain not found.');
    return domain;
  }
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}
