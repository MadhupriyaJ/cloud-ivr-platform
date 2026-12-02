import { Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { phoneLast10 } from '../../../common/phone';
import {
  CardBlockReason,
  CbsAccount,
  CbsAdapter,
  CbsBankProfile,
  CbsCard,
  CbsCardBlock,
  CbsCustomer,
  CbsError,
  CbsHealth,
  CbsLoan,
  CbsServiceRequest,
  CbsTransaction,
  CbsVerification,
  SERVICE_REQUEST_STATUSES,
  ServiceRequestKind,
  ServiceRequestStatus,
  VerificationFactor,
  maskAccountNumber,
} from './cbs.types';

/**
 * CBS_PROVIDER=http: the bank's core banking system (or the bank's API
 * gateway / middleware in front of it) exposing the REST contract in
 * docs/CBS_INTEGRATION.md. This is where production plugs in.
 *
 * - Auth: API key header, static bearer token, or OAuth2 client credentials
 *   (token cached until shortly before it expires). Mutual TLS, when the bank
 *   requires it, is set up at the network / gateway level (see the doc).
 * - Every request has a timeout. Reads are retried on network errors, 429 and
 *   5xx with backoff; writes are retried only because they carry an
 *   Idempotency-Key, so a retry cannot block a card or raise a request twice.
 * - Responses are validated, and any full account / card number the bank
 *   returns is cut to its last 4 digits here, before anything else sees it.
 */
export type HttpCbsConfig = {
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

export function httpCbsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): HttpCbsConfig {
  const number = (value: string | undefined, fallback: number, min: number, max: number) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
  };
  const authType = (env.CBS_AUTH_TYPE || 'api_key').trim().toLowerCase();
  return {
    baseUrl: (env.CBS_BASE_URL || '').trim().replace(/\/+$/, ''),
    authType: authType === 'bearer' || authType === 'oauth2' ? authType : 'api_key',
    apiKey: env.CBS_API_KEY?.trim(),
    apiKeyHeader: (env.CBS_API_KEY_HEADER || 'X-Api-Key').trim(),
    bearerToken: env.CBS_BEARER_TOKEN?.trim(),
    tokenUrl: env.CBS_TOKEN_URL?.trim(),
    clientId: env.CBS_CLIENT_ID?.trim(),
    clientSecret: env.CBS_CLIENT_SECRET?.trim(),
    scope: env.CBS_SCOPE?.trim(),
    timeoutMs: number(env.CBS_TIMEOUT_MS, 8000, 500, 60000),
    retries: number(env.CBS_RETRIES, 2, 0, 5),
  };
}

/** Problems that make the configuration unusable (reported at start-up and by the health check). */
export function httpCbsConfigProblems(config: HttpCbsConfig): string[] {
  const problems: string[] = [];
  if (!/^https:\/\//.test(config.baseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(config.baseUrl)) {
    problems.push('CBS_BASE_URL must be an https:// URL.');
  }
  if (config.authType === 'api_key' && !config.apiKey) problems.push('CBS_API_KEY is required for CBS_AUTH_TYPE=api_key.');
  if (config.authType === 'bearer' && !config.bearerToken) problems.push('CBS_BEARER_TOKEN is required for CBS_AUTH_TYPE=bearer.');
  if (config.authType === 'oauth2' && !(config.tokenUrl && config.clientId && config.clientSecret)) {
    problems.push('CBS_TOKEN_URL, CBS_CLIENT_ID and CBS_CLIENT_SECRET are required for CBS_AUTH_TYPE=oauth2.');
  }
  return problems;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class HttpCbsAdapter implements CbsAdapter {
  readonly provider = 'http';
  private readonly logger = new Logger(HttpCbsAdapter.name);
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly config: HttpCbsConfig,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  /* ───────────────────────────── identity ───────────────────────────── */

  async findCustomersByPhone(phone: string): Promise<CbsCustomer[]> {
    const digits = phoneLast10(phone);
    if (digits.length < 10) return [];
    return list(await this.get(`/customers?phone=${digits}`), 'customers').map(mapCustomer);
  }

  async getCustomer(customerId: string): Promise<CbsCustomer | null> {
    try {
      return mapCustomer(await this.get(`/customers/${enc(customerId)}`));
    } catch (error) {
      if (error instanceof CbsError && error.kind === 'not_found') return null;
      throw error;
    }
  }

  async verifyCustomer(phone: string, factor: VerificationFactor): Promise<CbsVerification> {
    const digits = phoneLast10(phone);
    if (digits.length < 10) return { verified: false, reason: 'not_found' };
    if (factor.dateOfBirth && !DATE.test(factor.dateOfBirth)) throw new CbsError('invalid_request', 'dateOfBirth must be YYYY-MM-DD.');
    // A read: the same question twice gives the same answer, so it may be retried.
    const payload = await this.request(
      'POST',
      '/customers/verify',
      { phone: digits, dateOfBirth: factor.dateOfBirth ?? null, cardLast4: factor.cardLast4 ?? null, customerId: factor.customerCode ?? null },
      undefined,
      this.config.retries,
    );
    if (payload?.verified === true) return { verified: true, customer: mapCustomer(payload.customer) };
    const reason = ['not_found', 'mismatch', 'customer_blocked'].includes(payload?.reason) ? payload.reason : 'mismatch';
    return { verified: false, reason };
  }

  /* ───────────────────────────── read ───────────────────────────── */

  async listAccounts(customerId: string): Promise<CbsAccount[]> {
    return list(await this.get(`/customers/${enc(customerId)}/accounts`), 'accounts').map(mapAccount);
  }

  async getRecentTransactions(accountId: string, limit: number): Promise<CbsTransaction[]> {
    const capped = Math.max(1, Math.min(Math.floor(limit) || 5, 50));
    return list(await this.get(`/accounts/${enc(accountId)}/transactions?limit=${capped}`), 'transactions').map((row) => ({
      transactionId: requireString(row.id, 'transaction.id'),
      accountId,
      postedAt: requireString(row.postedAt, 'transaction.postedAt'),
      description: String(row.description ?? ''),
      amount: Math.abs(requireNumber(row.amount, 'transaction.amount')),
      direction: /^(credit|cr|c)$/i.test(String(row.direction)) ? 'credit' : 'debit',
      balanceAfter: row.balanceAfter == null ? null : Number(row.balanceAfter),
    }));
  }

  async listCards(customerId: string): Promise<CbsCard[]> {
    return list(await this.get(`/customers/${enc(customerId)}/cards`), 'cards').map(mapCard);
  }

  async listServiceRequests(customerId: string): Promise<CbsServiceRequest[]> {
    return list(await this.get(`/customers/${enc(customerId)}/service-requests`), 'service requests').map(mapRequest);
  }

  async listLoans(customerId: string): Promise<CbsLoan[]> {
    return list(await this.get(`/customers/${enc(customerId)}/loans`), 'loans').map((row) => ({
      loanId: requireString(row.id, 'loan.id'),
      last4: lastFour(row.last4 ?? row.number, 'loan.last4'),
      loanType: String(row.type ?? 'loan'),
      outstandingAmount: requireNumber(row.outstanding, 'loan.outstanding'),
      emiAmount: requireNumber(row.emi, 'loan.emi'),
      nextEmiDate: row.nextEmiDate ? String(row.nextEmiDate).slice(0, 10) : null,
      status: String(row.status ?? 'active'),
    }));
  }

  /** Optional in the contract: a bank without /bank-profile gets an empty profile. */
  async getBankProfile(): Promise<CbsBankProfile> {
    try {
      const row = await this.get('/bank-profile');
      return {
        products: Array.isArray(row?.products) ? row.products.map(String) : [],
        branches: Array.isArray(row?.branches)
          ? row.branches.map((branch: any) => ({ name: String(branch.name ?? ''), city: String(branch.city ?? ''), hours: String(branch.hours ?? '') }))
          : [],
        helpline: row?.helpline ? String(row.helpline) : null,
      };
    } catch (error) {
      if (error instanceof CbsError && error.kind === 'not_found') return { products: [], branches: [], helpline: null };
      throw error;
    }
  }

  /* ───────────────────────────── write ───────────────────────────── */

  async blockCard(cardId: string, reason: CardBlockReason, key: string): Promise<CbsCardBlock> {
    const row = await this.send('POST', `/cards/${enc(cardId)}/block`, { reason, channel: 'ivr' }, key);
    if (String(row?.status).toLowerCase() !== 'blocked') throw new CbsError('bad_response', 'card block: status is not blocked');
    return {
      cardId: requireString(row.id ?? cardId, 'card.id'),
      last4: lastFour(row.last4, 'card.last4'),
      status: 'blocked',
      blockReference: requireString(row.blockReference, 'card.blockReference'),
      alreadyBlocked: Boolean(row.alreadyBlocked),
    };
  }

  async createServiceRequest(input: {
    customerId: string;
    kind: ServiceRequestKind;
    accountId?: string;
    details: Record<string, unknown>;
    idempotencyKey: string;
  }): Promise<CbsServiceRequest> {
    const body = { customerId: input.customerId, kind: input.kind, accountId: input.accountId ?? null, details: input.details, channel: 'ivr' };
    return mapRequest(await this.send('POST', '/service-requests', body, input.idempotencyKey));
  }

  /* ───────────────────────────── staff ───────────────────────────── */

  async searchCustomers(query: string, limit: number): Promise<CbsCustomer[]> {
    const params = new URLSearchParams({ search: String(query || '').trim().slice(0, 80), limit: String(limit) });
    return list(await this.get(`/customers?${params.toString()}`), 'customers').map(mapCustomer);
  }

  async listAllServiceRequests(filter: { status?: ServiceRequestStatus; limit: number }): Promise<CbsServiceRequest[]> {
    const params = new URLSearchParams({ limit: String(filter.limit) });
    if (filter.status) params.set('status', filter.status);
    return list(await this.get(`/service-requests?${params.toString()}`), 'service requests').map(mapRequest);
  }

  async updateServiceRequestStatus(requestId: string, status: ServiceRequestStatus): Promise<CbsServiceRequest> {
    return mapRequest(await this.send('PATCH', `/service-requests/${enc(requestId)}`, { status }, cbsIdempotencyKey('sr-status', requestId, status)));
  }

  async health(): Promise<CbsHealth> {
    const started = Date.now();
    const problems = httpCbsConfigProblems(this.config);
    if (problems.length) return { provider: this.provider, ok: false, latencyMs: 0, detail: problems.join(' ') };
    try {
      await this.request('GET', '/health', undefined, undefined, 0);
      return { provider: this.provider, ok: true, latencyMs: Date.now() - started };
    } catch (error) {
      return { provider: this.provider, ok: false, latencyMs: Date.now() - started, detail: (error as Error).message.slice(0, 200) };
    }
  }

  /* ───────────────────────────── transport ───────────────────────────── */

  private get(path: string): Promise<any> {
    return this.request('GET', path, undefined, undefined, this.config.retries);
  }

  private send(method: 'POST' | 'PATCH', path: string, body: unknown, key: string): Promise<any> {
    return this.request(method, path, body, key, this.config.retries);
  }

  private async request(method: string, path: string, body: unknown, key: string | undefined, retries: number): Promise<any> {
    let lastError: CbsError | null = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0) await this.sleep(300 * 3 ** (attempt - 1));
      try {
        return await this.once(method, path, body, key);
      } catch (error) {
        lastError = error instanceof CbsError ? error : new CbsError('unavailable', String(error));
        if (lastError.kind !== 'unavailable') throw lastError;
        // Paths carry ids only (never phone numbers in the path), so they are safe to log.
        this.logger.warn(`CBS ${method} ${path.split('?')[0]} failed (${lastError.message}); attempt ${attempt + 1}/${retries + 1}`);
      }
    }
    throw lastError!;
  }

  private async once(method: string, path: string, body: unknown, key?: string): Promise<any> {
    const headers: Record<string, string> = { Accept: 'application/json', ...(await this.authHeaders()) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (key) headers['Idempotency-Key'] = key;

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.config.baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (error) {
      const timedOut = (error as Error)?.name === 'TimeoutError' || (error as Error)?.name === 'AbortError';
      throw new CbsError('unavailable', timedOut ? `timeout after ${this.config.timeoutMs} ms` : `network error: ${(error as Error)?.message}`);
    }

    if (response.status === 401 || response.status === 403) {
      this.token = null;
      throw new CbsError('auth', `CBS rejected credentials (${response.status})`, response.status);
    }
    if (response.status === 404) throw new CbsError('not_found', 'not found', 404);
    if (response.status === 409) throw new CbsError('conflict', 'conflict', 409);
    if (response.status === 400 || response.status === 422) throw new CbsError('invalid_request', `rejected (${response.status})`, response.status);
    if (response.status === 429 || response.status >= 500) throw new CbsError('unavailable', `CBS returned ${response.status}`, response.status);
    if (!response.ok) throw new CbsError('bad_response', `unexpected status ${response.status}`, response.status);
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch {
      throw new CbsError('bad_response', 'response is not JSON');
    }
  }

  private async authHeaders(): Promise<Record<string, string>> {
    if (this.config.authType === 'api_key') return { [this.config.apiKeyHeader || 'X-Api-Key']: this.config.apiKey || '' };
    if (this.config.authType === 'bearer') return { Authorization: `Bearer ${this.config.bearerToken || ''}` };
    if (this.token && this.token.expiresAt > Date.now() + 30_000) return { Authorization: `Bearer ${this.token.value}` };

    let response: Response;
    try {
      response = await this.fetchImpl(this.config.tokenUrl || '', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: this.config.clientId || '',
          client_secret: this.config.clientSecret || '',
          ...(this.config.scope ? { scope: this.config.scope } : {}),
        }).toString(),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (error) {
      throw new CbsError('unavailable', `token endpoint unreachable: ${(error as Error)?.message}`);
    }
    if (!response.ok) throw new CbsError(response.status >= 500 ? 'unavailable' : 'auth', `token endpoint returned ${response.status}`, response.status);
    const payload: any = await response.json().catch(() => ({}));
    if (!payload.access_token) throw new CbsError('auth', 'token endpoint returned no access_token');
    this.token = { value: String(payload.access_token), expiresAt: Date.now() + Number(payload.expires_in || 300) * 1000 };
    return { Authorization: `Bearer ${this.token.value}` };
  }
}

/* ───────────────────────────── mapping ───────────────────────────── */

const enc = (value: string) => encodeURIComponent(requireString(value, 'id'));

function list(value: unknown, what: string): any[] {
  if (!Array.isArray(value)) throw new CbsError('bad_response', `${what}: expected a list`);
  return value;
}

function requireString(value: unknown, field: string): string {
  if (value === undefined || value === null || String(value).trim() === '') {
    throw new CbsError('bad_response', `CBS response is missing ${field}`);
  }
  return String(value);
}

function requireNumber(value: unknown, field: string): number {
  const number = Number(value);
  if (value === undefined || value === null || value === '' || !Number.isFinite(number)) {
    throw new CbsError('bad_response', `CBS response is missing ${field}`);
  }
  return number;
}

/** Last 4 digits of whatever the bank sent (a full number is cut here and goes no further). */
function lastFour(value: unknown, field: string): string {
  const digits = requireString(value, field).replace(/\D/g, '');
  if (digits.length < 4) throw new CbsError('bad_response', `CBS response has an invalid ${field}`);
  return digits.slice(-4);
}

function mapCustomer(row: any): CbsCustomer {
  return {
    customerId: requireString(row?.id, 'customer.id'),
    customerCode: requireString(row?.code ?? row?.id, 'customer.code'),
    fullName: requireString(row?.fullName, 'customer.fullName'),
    phoneNumber: requireString(row?.phone, 'customer.phone'),
    status: String(row?.status ?? 'active'),
    segment: row?.segment ?? null,
    branchName: row?.branch ?? null,
  };
}

function mapAccount(row: any): CbsAccount {
  const last4 = lastFour(row?.last4 ?? row?.maskedNumber ?? row?.number, 'account.last4');
  return {
    accountId: requireString(row?.id, 'account.id'),
    last4,
    maskedNumber: row?.number ? maskAccountNumber(String(row.number)).masked : `XXXXXXXX${last4}`,
    accountType: String(row?.type ?? 'account'),
    currency: String(row?.currency ?? 'INR'),
    availableBalance: requireNumber(row?.availableBalance, 'account.availableBalance'),
    ledgerBalance: row?.ledgerBalance == null ? requireNumber(row?.availableBalance, 'account.availableBalance') : Number(row.ledgerBalance),
    status: String(row?.status ?? 'active'),
  };
}

function mapCard(row: any): CbsCard {
  return {
    cardId: requireString(row?.id, 'card.id'),
    last4: lastFour(row?.last4 ?? row?.number, 'card.last4'),
    cardType: String(row?.type ?? 'debit'),
    network: row?.network ?? null,
    status: String(row?.status ?? 'active').toLowerCase(),
    linkedAccountLast4: row?.linkedAccountLast4 ? String(row.linkedAccountLast4).replace(/\D/g, '').slice(-4) : null,
    blockReference: row?.blockReference ?? null,
  };
}

function mapRequest(row: any): CbsServiceRequest {
  const status = String(row?.status ?? 'open').toLowerCase() as ServiceRequestStatus;
  return {
    requestId: requireString(row?.id, 'serviceRequest.id'),
    reference: requireString(row?.reference ?? row?.id, 'serviceRequest.reference'),
    customerId: requireString(row?.customerId, 'serviceRequest.customerId'),
    kind: String(row?.kind ?? 'other') as ServiceRequestKind,
    status: SERVICE_REQUEST_STATUSES.includes(status) ? status : 'open',
    accountLast4: row?.accountLast4 ? String(row.accountLast4).replace(/\D/g, '').slice(-4) : null,
    details: row?.details && typeof row.details === 'object' ? row.details : {},
    channel: String(row?.channel ?? 'ivr'),
    createdAt: requireString(row?.createdAt, 'serviceRequest.createdAt'),
    updatedAt: String(row?.updatedAt ?? row?.createdAt),
  };
}

/** Deterministic key so a retried or repeated write is the same write. */
export function cbsIdempotencyKey(...parts: Array<string | null | undefined>): string {
  return createHash('sha256').update(parts.map((part) => String(part ?? '')).join('|')).digest('hex').slice(0, 40);
}
