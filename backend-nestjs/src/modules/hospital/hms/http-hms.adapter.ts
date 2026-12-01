import { Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { findBookingConflict } from '../booking-rules';
import { HmsAdapter, HmsAppointment, HmsBill, HmsDoctor, HmsError, HmsHealth, HmsLabReport, HmsPatient, HmsReminderRow, HmsSlot } from './hms.types';

/**
 * Adapter for an external HMS exposing the REST contract in
 * docs/HMS_INTEGRATION.md. Each hospital's real HMS either implements that
 * contract directly or sits behind a small integration service that does.
 *
 * - Auth: API key header, static bearer token, or OAuth2 client credentials
 *   (token cached until shortly before it expires).
 * - Every request has a timeout. Reads are retried on network errors, 429
 *   and 5xx with backoff; writes are retried only because they carry an
 *   Idempotency-Key, so a retry cannot double-book.
 * - Responses are validated; anything malformed becomes HmsError('bad_response').
 */
export type HttpHmsConfig = {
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

export function httpHmsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): HttpHmsConfig {
  const number = (value: string | undefined, fallback: number, min: number, max: number) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
  };
  const authType = (env.HMS_AUTH_TYPE || 'api_key').trim().toLowerCase();
  return {
    baseUrl: (env.HMS_BASE_URL || '').trim().replace(/\/+$/, ''),
    authType: authType === 'bearer' || authType === 'oauth2' ? authType : 'api_key',
    apiKey: env.HMS_API_KEY?.trim(),
    apiKeyHeader: (env.HMS_API_KEY_HEADER || 'X-Api-Key').trim(),
    bearerToken: env.HMS_BEARER_TOKEN?.trim(),
    tokenUrl: env.HMS_TOKEN_URL?.trim(),
    clientId: env.HMS_CLIENT_ID?.trim(),
    clientSecret: env.HMS_CLIENT_SECRET?.trim(),
    scope: env.HMS_SCOPE?.trim(),
    timeoutMs: number(env.HMS_TIMEOUT_MS, 8000, 500, 60000),
    retries: number(env.HMS_RETRIES, 2, 0, 5),
  };
}

/** Problems that make the configuration unusable (reported at start-up and by the health check). */
export function httpHmsConfigProblems(config: HttpHmsConfig): string[] {
  const problems: string[] = [];
  if (!/^https:\/\//.test(config.baseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(config.baseUrl)) {
    problems.push('HMS_BASE_URL must be an https:// URL.');
  }
  if (config.authType === 'api_key' && !config.apiKey) problems.push('HMS_API_KEY is required for HMS_AUTH_TYPE=api_key.');
  if (config.authType === 'bearer' && !config.bearerToken) problems.push('HMS_BEARER_TOKEN is required for HMS_AUTH_TYPE=bearer.');
  if (config.authType === 'oauth2' && !(config.tokenUrl && config.clientId && config.clientSecret)) {
    problems.push('HMS_TOKEN_URL, HMS_CLIENT_ID and HMS_CLIENT_SECRET are required for HMS_AUTH_TYPE=oauth2.');
  }
  return problems;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}$/;

export class HttpHmsAdapter implements HmsAdapter {
  readonly provider = 'http';
  private readonly logger = new Logger(HttpHmsAdapter.name);
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly config: HttpHmsConfig,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  /* ───────────────────────────── contract ───────────────────────────── */

  async findPatientByPhone(phone: string): Promise<HmsPatient | null> {
    const digits = String(phone || '').replace(/\D/g, '').slice(-10);
    if (digits.length < 10) return null;
    const rows = await this.get<any[]>(`/patients?phone=${encodeURIComponent(digits)}`);
    const first = Array.isArray(rows) ? rows[0] : null;
    return first ? mapPatient(first) : null;
  }

  async findPatientsByPhone(phone: string): Promise<HmsPatient[]> {
    const digits = String(phone || '').replace(/\D/g, '').slice(-10);
    if (digits.length < 10) return [];
    const rows = await this.get<any[]>(`/patients?phone=${encodeURIComponent(digits)}`);
    return (Array.isArray(rows) ? rows : []).map(mapPatient);
  }

  async getPatient(patientId: string): Promise<HmsPatient | null> {
    try {
      return mapPatient(await this.get(`/patients/${encodeURIComponent(patientId)}`));
    } catch (error) {
      if (error instanceof HmsError && error.kind === 'not_found') return null;
      throw error;
    }
  }

  async createPatient(input: Parameters<HmsAdapter['createPatient']>[0]): Promise<HmsPatient> {
    if (!input.fullName?.trim() || String(input.phoneNumber || '').replace(/\D/g, '').length < 10) {
      throw new HmsError('invalid_request', 'Name and a 10-digit phone number are required.');
    }
    if (input.dateOfBirth && !DATE.test(input.dateOfBirth)) throw new HmsError('invalid_request', 'dateOfBirth must be YYYY-MM-DD.');
    const body = {
      fullName: input.fullName.trim(),
      phone: input.phoneNumber,
      dateOfBirth: input.dateOfBirth ?? null,
      consent: input.consentRecordedAt
        ? { recordedAt: input.consentRecordedAt.toISOString(), source: input.consentSource, noticeVersion: input.privacyNoticeVersion }
        : undefined,
    };
    return mapPatient(await this.send('POST', '/patients', body, idempotencyKey('patient', body.phone, body.fullName)));
  }

  async listDoctors(): Promise<HmsDoctor[]> {
    const rows = await this.get<any[]>('/doctors');
    if (!Array.isArray(rows)) throw new HmsError('bad_response', 'doctors: expected a list');
    return rows.map((row) => ({
      doctorId: requireString(row.id, 'doctor.id'),
      doctorName: requireString(row.name, 'doctor.name'),
      departmentId: String(row.departmentId ?? row.department ?? ''),
      departmentName: requireString(row.department, 'doctor.department'),
      specialization: row.specialization ?? null,
      consultationFee: row.consultationFee != null ? Number(row.consultationFee) : null,
    }));
  }

  async getDoctorSlots(doctorId: string): Promise<HmsSlot[]> {
    const rows = await this.get<any[]>(`/doctors/${encodeURIComponent(requireString(doctorId, 'doctorId'))}/slots?days=14`);
    if (!Array.isArray(rows)) throw new HmsError('bad_response', 'slots: expected a list');
    return rows
      .filter((row) => DATE.test(String(row.date)) && TIME.test(String(row.startTime).slice(0, 5)))
      .map((row) => ({ scheduleDate: String(row.date), startTime: String(row.startTime).slice(0, 5), availableSlots: Number(row.available ?? 0) }));
  }

  async listUpcomingAppointmentsForPatient(patientId: string): Promise<HmsAppointment[]> {
    const rows = await this.get<any[]>(`/patients/${encodeURIComponent(patientId)}/appointments?upcoming=true`);
    return (Array.isArray(rows) ? rows : []).map(mapAppointment);
  }

  async findConflictingAppointment(patientId: string, doctorId: string, date: string, time: string, excludeAppointmentId?: string) {
    const upcoming = await this.listUpcomingAppointmentsForPatient(patientId);
    const exclude = String(excludeAppointmentId || '').toLowerCase();
    const active = upcoming.filter(
      (row) => !/cancel/i.test(String(row.appointmentStatus || '')) && (!exclude || String(row.appointmentId).toLowerCase() !== exclude),
    );
    const hit = findBookingConflict(active, { doctorId, date, time }, (row) => ({
      doctorId: String(row.doctorId || ''),
      date: String(row.appointmentDate).slice(0, 10),
      time: String(row.appointmentTime),
    }));
    return hit ? { ...hit.row, sameDoctor: hit.sameDoctor } : null;
  }

  async createAppointment(input: Parameters<HmsAdapter['createAppointment']>[0]): Promise<HmsAppointment> {
    if (!DATE.test(input.appointmentDate) || !TIME.test(input.appointmentTime)) {
      throw new HmsError('invalid_request', 'Date must be YYYY-MM-DD and time HH:MM.');
    }
    const body = {
      patientId: input.patientId,
      doctorId: input.doctorId,
      date: input.appointmentDate,
      time: input.appointmentTime,
      reason: input.reasonForVisit ?? null,
      channel: 'ivr',
      externalReference: input.conversationId ?? null,
    };
    return mapAppointment(await this.send('POST', '/appointments', body, input.idempotencyKey));
  }

  async findPatientAppointmentByReference(patientId: string, reference: string): Promise<HmsAppointment | null> {
    const wanted = String(reference || '').replace(/[^a-z0-9]/gi, '').toUpperCase();
    if (wanted.length < 4) return null;
    const upcoming = await this.listUpcomingAppointmentsForPatient(patientId);
    return upcoming.find((row) => String(row.appointmentCode).replace(/[^a-z0-9]/gi, '').toUpperCase().endsWith(wanted)) ?? null;
  }

  async getAppointment(appointmentId: string): Promise<HmsAppointment> {
    return mapAppointment(await this.get(`/appointments/${encodeURIComponent(appointmentId)}`));
  }

  async cancelAppointment(appointmentId: string): Promise<void> {
    await this.send('POST', `/appointments/${encodeURIComponent(appointmentId)}/cancel`, {}, idempotencyKey('cancel', appointmentId));
  }

  async rescheduleAppointment(appointmentId: string, change: { appointmentDate: string; appointmentTime: string }): Promise<HmsAppointment> {
    if (!DATE.test(change.appointmentDate) || !TIME.test(change.appointmentTime)) {
      throw new HmsError('invalid_request', 'Date must be YYYY-MM-DD and time HH:MM.');
    }
    const body = { date: change.appointmentDate, time: change.appointmentTime };
    return mapAppointment(
      await this.send('POST', `/appointments/${encodeURIComponent(appointmentId)}/reschedule`, body, idempotencyKey('reschedule', appointmentId, body.date, body.time)),
    );
  }

  async getLabReports(patientCode: string): Promise<HmsLabReport[]> {
    const rows = await this.get<any[]>(`/patients/${encodeURIComponent(patientCode)}/lab-reports`);
    return (Array.isArray(rows) ? rows : []).map((row) => ({
      reportNumber: row.reportNumber ?? row.id,
      testName: requireString(row.testName, 'report.testName'),
      reportStatus: requireString(row.status, 'report.status'),
      resultSummary: row.resultSummary ?? null,
      reportDate: row.reportDate ?? null,
    }));
  }

  async getBilling(patientCode: string): Promise<HmsBill[]> {
    const rows = await this.get<any[]>(`/patients/${encodeURIComponent(patientCode)}/bills`);
    return (Array.isArray(rows) ? rows : []).map((row) => ({
      invoiceNumber: requireString(row.invoiceNumber, 'bill.invoiceNumber'),
      totalAmount: Number(row.total ?? 0),
      paidAmount: Number(row.paid ?? 0),
      billingStatus: String(row.status ?? 'unknown'),
      dueDate: row.dueDate ?? null,
    }));
  }

  async listAppointmentsForReminders(fromDate: string, toDate: string): Promise<HmsReminderRow[]> {
    if (!DATE.test(fromDate) || !DATE.test(toDate)) throw new HmsError('invalid_request', 'Dates must be YYYY-MM-DD.');
    const rows = await this.get<any[]>(`/appointments?from=${fromDate}&to=${toDate}&status=booked`);
    return (Array.isArray(rows) ? rows : []).map((row) => ({
      appointmentId: requireString(row.id, 'appointment.id'),
      appointmentCode: requireString(row.code ?? row.id, 'appointment.code'),
      appointmentDate: requireString(row.date, 'appointment.date').slice(0, 10),
      appointmentTime: requireString(row.time, 'appointment.time').slice(0, 5),
      patientId: requireString(row.patientId, 'appointment.patientId'),
      patientName: String(row.patientName ?? ''),
      phoneNumber: requireString(row.patientPhone, 'appointment.patientPhone'),
      doctorName: String(row.doctorName ?? ''),
      departmentName: String(row.department ?? ''),
      smsOptIn: row.smsOptIn === undefined ? undefined : Boolean(row.smsOptIn),
      voiceOptIn: row.voiceOptIn === undefined ? undefined : Boolean(row.voiceOptIn),
    }));
  }

  async health(): Promise<HmsHealth> {
    const started = Date.now();
    const problems = httpHmsConfigProblems(this.config);
    if (problems.length) return { provider: this.provider, ok: false, latencyMs: 0, detail: problems.join(' ') };
    try {
      await this.request('GET', '/health', undefined, undefined, 0);
      return { provider: this.provider, ok: true, latencyMs: Date.now() - started };
    } catch (error) {
      return { provider: this.provider, ok: false, latencyMs: Date.now() - started, detail: (error as Error).message.slice(0, 200) };
    }
  }

  /* ───────────────────────────── transport ───────────────────────────── */

  private get<T = any>(path: string): Promise<T> {
    return this.request('GET', path, undefined, undefined, this.config.retries);
  }

  private send(method: 'POST' | 'PUT', path: string, body: unknown, key: string): Promise<any> {
    return this.request(method, path, body, key, this.config.retries);
  }

  private async request(method: string, path: string, body: unknown, key: string | undefined, retries: number): Promise<any> {
    let lastError: HmsError | null = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0) await this.sleep(300 * 3 ** (attempt - 1));
      try {
        return await this.once(method, path, body, key);
      } catch (error) {
        lastError = error instanceof HmsError ? error : new HmsError('unavailable', String(error));
        const retryable = lastError.kind === 'unavailable';
        if (!retryable) throw lastError;
        this.logger.warn(`HMS ${method} ${path} failed (${lastError.message}); attempt ${attempt + 1}/${retries + 1}`);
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
      throw new HmsError('unavailable', timedOut ? `timeout after ${this.config.timeoutMs} ms` : `network error: ${(error as Error)?.message}`);
    }

    if (response.status === 401 || response.status === 403) {
      this.token = null;
      throw new HmsError('auth', `HMS rejected credentials (${response.status})`, response.status);
    }
    if (response.status === 404) throw new HmsError('not_found', 'not found', 404);
    if (response.status === 409) throw new HmsError('conflict', 'conflict', 409);
    if (response.status === 400 || response.status === 422) throw new HmsError('invalid_request', `rejected (${response.status})`, response.status);
    if (response.status === 429 || response.status >= 500) throw new HmsError('unavailable', `HMS returned ${response.status}`, response.status);
    if (!response.ok) throw new HmsError('bad_response', `unexpected status ${response.status}`, response.status);
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch {
      throw new HmsError('bad_response', 'response is not JSON');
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
      throw new HmsError('unavailable', `token endpoint unreachable: ${(error as Error)?.message}`);
    }
    if (!response.ok) throw new HmsError(response.status >= 500 ? 'unavailable' : 'auth', `token endpoint returned ${response.status}`, response.status);
    const payload: any = await response.json().catch(() => ({}));
    if (!payload.access_token) throw new HmsError('auth', 'token endpoint returned no access_token');
    this.token = { value: String(payload.access_token), expiresAt: Date.now() + Number(payload.expires_in || 300) * 1000 };
    return { Authorization: `Bearer ${this.token.value}` };
  }
}

/* ───────────────────────────── mapping ───────────────────────────── */

function requireString(value: unknown, field: string): string {
  if (value === undefined || value === null || String(value).trim() === '') {
    throw new HmsError('bad_response', `HMS response is missing ${field}`);
  }
  return String(value);
}

function mapPatient(row: any): HmsPatient {
  return {
    patientId: requireString(row?.id, 'patient.id'),
    patientCode: requireString(row?.code ?? row?.id, 'patient.code'),
    fullName: requireString(row?.fullName, 'patient.fullName'),
    phoneNumber: requireString(row?.phone, 'patient.phone'),
    dateOfBirth: row?.dateOfBirth ? String(row.dateOfBirth).slice(0, 10) : null,
  };
}

function mapAppointment(row: any): HmsAppointment {
  return {
    appointmentId: requireString(row?.id, 'appointment.id'),
    appointmentCode: requireString(row?.code ?? row?.id, 'appointment.code'),
    doctorId: row?.doctorId,
    doctorName: row?.doctorName,
    departmentName: row?.department,
    appointmentDate: requireString(row?.date, 'appointment.date'),
    appointmentTime: requireString(row?.time, 'appointment.time'),
    appointmentStatus: row?.status,
  };
}

/** Deterministic key so a retried or repeated write is the same write. */
export function idempotencyKey(...parts: Array<string | null | undefined>): string {
  return createHash('sha256').update(parts.map((part) => String(part ?? '')).join('|')).digest('hex').slice(0, 40);
}
