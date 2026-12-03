import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * How one domain reaches its client's own system: a hospital's HMS, a bank's
 * core banking system (015_domain_data.sql). No row = the deployment default
 * (HMS_* / CBS_* in .env), or the built-in database / mock bank.
 *
 * Secrets (API key, bearer token, OAuth client secret) are stored encrypted
 * in SecretsCiphertext (integration-secrets.ts) and never returned by the API.
 */
@Entity({ name: 'DomainIntegrations' })
export class DomainIntegrationEntity {
  @PrimaryColumn({ name: 'DomainId', type: 'uniqueidentifier' })
  domainId!: string;

  /** 'http' = the client's system over HTTPS; 'builtin' = this platform's own tables / mock. */
  @Column({ name: 'Provider', type: 'nvarchar', length: 20 })
  provider!: string;

  @Column({ name: 'BaseUrl', type: 'nvarchar', length: 500, nullable: true })
  baseUrl!: string | null;

  @Column({ name: 'AuthType', type: 'nvarchar', length: 20, nullable: true })
  authType!: string | null;

  @Column({ name: 'ApiKeyHeader', type: 'nvarchar', length: 80, nullable: true })
  apiKeyHeader!: string | null;

  @Column({ name: 'TokenUrl', type: 'nvarchar', length: 500, nullable: true })
  tokenUrl!: string | null;

  @Column({ name: 'ClientId', type: 'nvarchar', length: 200, nullable: true })
  clientId!: string | null;

  @Column({ name: 'Scope', type: 'nvarchar', length: 200, nullable: true })
  scope!: string | null;

  @Column({ name: 'TimeoutMs', type: 'int', nullable: true })
  timeoutMs!: number | null;

  @Column({ name: 'Retries', type: 'int', nullable: true })
  retries!: number | null;

  @Column({ name: 'SecretsCiphertext', type: 'nvarchar', nullable: true })
  secretsCiphertext!: string | null;

  @Column({ name: 'UpdatedAt', type: 'datetime2' })
  updatedAt!: Date;

  @Column({ name: 'UpdatedBy', type: 'nvarchar', length: 180, nullable: true })
  updatedBy!: string | null;
}
