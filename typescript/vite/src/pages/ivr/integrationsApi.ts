import { authJson } from '@/auth';

/**
 * Per-domain connections to the client's own system (/api/integrations,
 * super admin only): each hospital's HMS, each bank's core banking system.
 * Secrets are write-only: the API only says whether one is stored.
 */

export type AuthType = 'api_key' | 'bearer' | 'oauth2';

export type IntegrationSummary = {
  domainId: string;
  domainCode: string;
  displayName: string;
  organizationName: string;
  industry: string | null;
  /** 'domain' = its own setting; 'default' = .env (HMS_* / CBS_*) or built-in. */
  source: 'domain' | 'default';
  provider: 'http' | 'builtin' | null;
  baseUrl: string | null;
  authType: AuthType | null;
  apiKeyHeader: string | null;
  tokenUrl: string | null;
  clientId: string | null;
  scope: string | null;
  timeoutMs: number | null;
  retries: number | null;
  hasApiKey: boolean;
  hasBearerToken: boolean;
  hasClientSecret: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
};

/** Secrets: left out = keep the stored one; "" = remove it. */
export type SaveIntegrationPayload = {
  provider: 'http' | 'builtin';
  baseUrl?: string;
  authType?: AuthType;
  apiKeyHeader?: string;
  tokenUrl?: string;
  clientId?: string;
  scope?: string;
  timeoutMs?: number;
  retries?: number;
  apiKey?: string;
  bearerToken?: string;
  clientSecret?: string;
};

export type ConnectionTest = { provider: string; ok: boolean; latencyMs: number; detail?: string };

const path = (domainId: string) => `/api/integrations/${encodeURIComponent(domainId)}`;

export const fetchIntegrations = () => authJson<{ items: IntegrationSummary[] }>('/api/integrations').then((body) => body.items);

export const saveIntegration = (domainId: string, payload: SaveIntegrationPayload) =>
  authJson<IntegrationSummary>(path(domainId), { method: 'PUT', body: JSON.stringify(payload) });

export const resetIntegration = (domainId: string) => authJson<void>(path(domainId), { method: 'DELETE' });

export const testIntegration = (domainId: string) => authJson<ConnectionTest>(`${path(domainId)}/test`, { method: 'POST' });
