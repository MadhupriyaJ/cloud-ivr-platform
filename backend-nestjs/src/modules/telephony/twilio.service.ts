import { ForbiddenException, Injectable, Logger, Optional } from '@nestjs/common';
import { TelemetryService } from '../../common/telemetry';
import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Twilio REST + webhook security, implemented directly against the HTTP API.
 *
 * Only two things are needed from Twilio at runtime: verifying that a webhook
 * really came from them, and redirecting a live call to new TwiML (which is how
 * an escalation transfers the caller to a human mid-conversation).
 */
@Injectable()
export class TwilioService {
  private readonly logger = new Logger(TwilioService.name);

  constructor(@Optional() private readonly telemetry?: TelemetryService) {}

  get accountSid(): string {
    return (process.env.TWILIO_ACCOUNT_SID || '').trim();
  }

  get authToken(): string {
    return (process.env.TWILIO_AUTH_TOKEN || '').trim();
  }

  get callerId(): string {
    return (process.env.TWILIO_CALLER_ID || '').trim();
  }

  get isConfigured(): boolean {
    return Boolean(this.accountSid && this.authToken);
  }

  /**
   * Signature checking is on by default. It can be switched off for local
   * testing only: in production (NODE_ENV=production) it is always on.
   */
  get signatureValidationEnabled(): boolean {
    if ((process.env.NODE_ENV || '').trim().toLowerCase() === 'production') return true;
    const raw = (process.env.VALIDATE_TWILIO_SIGNATURE || 'true').trim().toLowerCase();
    return !['false', 'no', '0'].includes(raw);
  }

  /**
   * Public base URL of this backend, used to build the callback URLs handed to
   * Twilio. Falls back to the host of the incoming request when unset.
   */
  publicBaseUrl(requestHost?: string, protocol = 'https'): string {
    const configured = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
    if (configured) {
      return configured;
    }
    return requestHost ? `${protocol}://${requestHost}` : '';
  }

  /**
   * Validate the `X-Twilio-Signature` header.
   *
   * Twilio signs the full request URL with the POST body parameters appended in
   * alphabetical order (key immediately followed by value), HMAC-SHA1 with the
   * auth token, base64 encoded.
   * https://www.twilio.com/docs/usage/security#validating-requests
   */
  validateSignature(input: {
    signature?: string;
    url: string;
    params: Record<string, unknown>;
  }): boolean {
    if (!this.signatureValidationEnabled) {
      return true;
    }
    if (!this.authToken) {
      this.logger.warn('TWILIO_AUTH_TOKEN is not set; refusing to accept signed webhooks.');
      return false;
    }
    if (!input.signature) {
      return false;
    }

    const payload = Object.keys(input.params)
      .sort()
      .reduce((acc, key) => acc + key + String(input.params[key] ?? ''), input.url);

    const expected = createHmac('sha1', this.authToken).update(Buffer.from(payload, 'utf8')).digest();
    let provided: Buffer;
    try {
      provided = Buffer.from(input.signature, 'base64');
    } catch {
      return false;
    }

    return expected.length === provided.length && timingSafeEqual(expected, provided);
  }

  /**
   * Redirect an in-progress call to new TwiML. This is the mechanism behind a
   * live escalation: the caller is moved off the media stream and onto a
   * `<Dial>` that rings the human agent.
   */
  async redirectCall(callSid: string, twimlUrl: string): Promise<boolean> {
    if (!this.isConfigured) {
      this.logger.error('Cannot redirect call: TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN missing.');
      return false;
    }

    const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/Calls/${encodeURIComponent(callSid)}.json`;
    const body = new URLSearchParams({ Url: twimlUrl, Method: 'POST' });

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${this.accountSid}:${this.authToken}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      });

      if (!response.ok) {
        this.telemetry?.event('twilio.failure', { operation: 'redirect', status: response.status });
        this.logger.error(
          `Twilio redirect failed for ${callSid}: ${response.status} ${await response.text()}`,
        );
        return false;
      }
      this.logger.log(`Call ${callSid} redirected to ${twimlUrl}`);
      return true;
    } catch (error) {
      this.telemetry?.event('twilio.failure', { operation: 'redirect', status: 'network' });
      this.logger.error(`Twilio redirect error for ${callSid}: ${String(error)}`);
      return false;
    }
  }

  private get authHeader(): string {
    return `Basic ${Buffer.from(`${this.accountSid}:${this.authToken}`).toString('base64')}`;
  }

  /**
   * Start recording an in-progress call (only after the caller consented).
   * Twilio reports progress to `statusCallbackUrl`.
   */
  async startRecording(callSid: string, statusCallbackUrl: string): Promise<{ ok: true; recordingSid: string } | { ok: false; error: string }> {
    if (!this.isConfigured) return { ok: false, error: 'Twilio credentials missing' };
    const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/Calls/${encodeURIComponent(callSid)}/Recordings.json`;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: this.authHeader, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          RecordingStatusCallback: statusCallbackUrl,
          RecordingStatusCallbackEvent: 'in-progress completed absent failed',
          RecordingChannels: 'dual',
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const payload: any = await response.json().catch(() => ({}));
      if (!response.ok) {
        this.telemetry?.event('twilio.failure', { operation: 'recording', status: response.status });
        return { ok: false, error: `Twilio ${response.status}: ${payload?.message || 'recording failed'}` };
      }
      return { ok: true, recordingSid: String(payload.sid) };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  }

  /** Fetch recording audio with account credentials (media URLs must not be public). */
  async fetchRecording(recordingSid: string, format: 'mp3' | 'wav' = 'mp3'): Promise<Response> {
    if (!this.isConfigured) throw new Error('Twilio credentials missing');
    if (!/^RE[0-9a-f]{32}$/i.test(recordingSid)) throw new Error('Invalid recording id');
    return fetch(`https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/Recordings/${recordingSid}.${format}`, {
      headers: { Authorization: this.authHeader },
      signal: AbortSignal.timeout(30_000),
    });
  }

  /** Permanently delete a recording at Twilio. 404 counts as already deleted. */
  async deleteRecording(recordingSid: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.isConfigured) return { ok: false, error: 'Twilio credentials missing' };
    if (!/^RE[0-9a-f]{32}$/i.test(recordingSid)) return { ok: false, error: 'Invalid recording id' };
    try {
      const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/Recordings/${recordingSid}.json`, {
        method: 'DELETE',
        headers: { Authorization: this.authHeader },
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok || response.status === 404) return { ok: true };
      return { ok: false, error: `Twilio ${response.status}` };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  }

  /** Outbound call (reminder calls): Twilio fetches TwiML from `twimlUrl` when answered. */
  async placeCall(to: string, twimlUrl: string, statusCallbackUrl?: string): Promise<{ ok: true; sid: string } | { ok: false; error: string }> {
    if (!this.isConfigured || !this.callerId) return { ok: false, error: 'Twilio credentials or caller id missing' };
    try {
      const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/Calls.json`, {
        method: 'POST',
        headers: { Authorization: this.authHeader, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          To: to,
          From: this.callerId,
          Url: twimlUrl,
          Method: 'POST',
          ...(statusCallbackUrl ? { StatusCallback: statusCallbackUrl, StatusCallbackMethod: 'POST' } : {}),
          MachineDetection: 'Enable',
          Timeout: '30',
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const payload: any = await response.json().catch(() => ({}));
      if (!response.ok) {
        this.telemetry?.event('twilio.failure', { operation: 'call', status: response.status });
        return { ok: false, error: `Twilio ${response.status}: ${payload?.message || 'call failed'}` };
      }
      return { ok: true, sid: String(payload.sid) };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  }

  /**
   * Reject a webhook whose X-Twilio-Signature does not match (no-op when
   * validation is off outside production). Shared by webhook controllers.
   */
  assertWebhook(request: { headers: Record<string, any>; originalUrl?: string; protocol?: string; get?(name: string): string | undefined }, body: Record<string, unknown>): void {
    if (!this.signatureValidationEnabled) return;
    const forwardedProto = String(request.headers['x-forwarded-proto'] || '').split(',')[0];
    const host = String(request.headers['x-forwarded-host'] || request.get?.('host') || '');
    const base = this.publicBaseUrl(host, forwardedProto || request.protocol || 'https');
    const url = `${base}${request.originalUrl || ''}`;
    if (!this.validateSignature({ signature: request.headers['x-twilio-signature'], url, params: body ?? {} })) {
      this.logger.warn(`Rejected webhook with invalid Twilio signature: ${url}`);
      throw new ForbiddenException('Invalid Twilio signature');
    }
  }

  /** End a call from the server side. */
  async hangupCall(callSid: string): Promise<boolean> {
    if (!this.isConfigured) {
      return false;
    }
    const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/Calls/${encodeURIComponent(callSid)}.json`;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${this.accountSid}:${this.authToken}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ Status: 'completed' }),
      });
      return response.ok;
    } catch (error) {
      this.logger.error(`Twilio hangup error for ${callSid}: ${String(error)}`);
      return false;
    }
  }
}
