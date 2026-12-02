import { Injectable, Logger, Optional } from '@nestjs/common';
import { TelemetryService } from '../../common/telemetry';
import { maskPhone } from '../../common/masking';
import { WhatsAppService } from './whatsapp.service';
import { templateParams } from './notification-templates';

export type SmsResult =
  | { status: 'sent'; sid: string; to: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; error: string };

/**
 * Outbound patient messages: WhatsApp (Meta Cloud API) or SMS (Twilio).
 *
 * MESSAGING_CHANNEL=whatsapp sends every message as an approved WhatsApp
 * template (see notification-templates.ts); anything else, or no setting,
 * sends SMS through Twilio. Callers do not change when the channel does: they
 * pass the finished text (SMS) and its values (WhatsApp) every time.
 *
 * Never throws: an SMS is a courtesy after a booking, so a missing Twilio
 * setup or a send failure is reported back to the caller of `send` (and on to
 * the voice assistant) instead of failing the booking.
 *
 * Env: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_SMS_FROM (falls back
 * to TWILIO_CALLER_ID). Numbers without a country code get
 * SMS_DEFAULT_COUNTRY_CODE (default +91).
 *
 * India note: SMS to Indian numbers needs DLT registration of the sender and
 * template with the operators; on a Twilio trial only verified numbers work.
 */
@Injectable()
export class SmsService {
  private readonly logger = new Logger(SmsService.name);

  constructor(
    @Optional() private readonly telemetry?: TelemetryService,
    @Optional() private readonly whatsapp?: WhatsAppService,
  ) {}

  /** Which channel messages go out on. */
  get channel(): 'whatsapp' | 'sms' {
    const wanted = (process.env.MESSAGING_CHANNEL || 'sms').trim().toLowerCase();
    return wanted === 'whatsapp' && this.whatsapp ? 'whatsapp' : 'sms';
  }

  /** How the assistant and staff should name the channel. */
  get channelLabel(): 'WhatsApp' | 'SMS' {
    return this.channel === 'whatsapp' ? 'WhatsApp' : 'SMS';
  }

  private get config() {
    return {
      accountSid: (process.env.TWILIO_ACCOUNT_SID || '').trim(),
      authToken: (process.env.TWILIO_AUTH_TOKEN || '').trim(),
      from: (process.env.TWILIO_SMS_FROM || process.env.TWILIO_CALLER_ID || '').trim(),
      countryCode: (process.env.SMS_DEFAULT_COUNTRY_CODE || '+91').trim(),
    };
  }

  get isConfigured(): boolean {
    if (this.channel === 'whatsapp') return Boolean(this.whatsapp?.isConfigured);
    const { accountSid, authToken, from } = this.config;
    return Boolean(accountSid && authToken && from);
  }

  /** E.164 form of a stored phone number, or null if it cannot be one. */
  toE164(raw: string): string | null {
    const digits = String(raw || '').replace(/[^\d+]/g, '');
    if (!digits) return null;
    if (digits.startsWith('+')) return /^\+\d{8,15}$/.test(digits) ? digits : null;
    const plain = digits.replace(/^0+/, '');
    if (plain.length === 10) return `${this.config.countryCode}${plain}`;
    if (plain.length >= 11 && plain.length <= 15) return `+${plain}`;
    return null;
  }

  /**
   * India DLT: when SMS_REQUIRE_DLT=true, a message whose template has no
   * registered id (NOTIFY_DLT_TEMPLATE_<KEY>) is not sent — operators would
   * drop it anyway.
   */
  get requiresDlt(): boolean {
    // DLT is an SMS rule; WhatsApp templates are approved by Meta instead.
    return this.channel === 'sms' && (process.env.SMS_REQUIRE_DLT || '').trim().toLowerCase() === 'true';
  }

  /** Registered DLT template id for a message type, if configured. */
  dltTemplateId(templateKey: string): string | null {
    return (process.env[`NOTIFY_DLT_TEMPLATE_${templateKey.toUpperCase()}`] || '').trim() || null;
  }

  async send(
    toRaw: string,
    body: string,
    options: { statusCallback?: string; templateKey?: string; vars?: Record<string, string | number | null | undefined> } = {},
  ): Promise<SmsResult> {
    if (this.channel === 'whatsapp') return this.sendWhatsApp(toRaw, options.templateKey || 'general', options.vars);
    const { accountSid, authToken, from } = this.config;
    if (!this.isConfigured) {
      return { status: 'skipped', reason: 'SMS is not configured (Twilio account, token or sender number missing).' };
    }
    const templateKey = options.templateKey || 'general';
    if (this.requiresDlt && !this.dltTemplateId(templateKey)) {
      this.logger.warn(`SMS "${templateKey}" not sent: no DLT template id (NOTIFY_DLT_TEMPLATE_${templateKey.toUpperCase()}).`);
      return { status: 'skipped', reason: `No approved DLT template for ${templateKey}.` };
    }
    const to = this.toE164(toRaw);
    if (!to) {
      return { status: 'skipped', reason: `"${maskPhone(toRaw)}" is not a valid mobile number.` };
    }

    try {
      const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          To: to,
          From: from,
          Body: body.slice(0, 600),
          ...(options.statusCallback ? { StatusCallback: options.statusCallback } : {}),
        }),
      });
      const payload: any = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = `Twilio ${response.status}: ${payload?.message || 'send failed'}`;
        this.telemetry?.event('twilio.failure', { operation: 'sms', status: response.status });
        this.logger.warn(`SMS to ${maskPhone(to)} failed — ${error}`);
        return { status: 'failed', error };
      }
      this.logger.log(`SMS ${payload.sid} sent to ${maskPhone(to)}`);
      return { status: 'sent', sid: String(payload.sid), to };
    } catch (error) {
      this.logger.warn(`SMS to ${maskPhone(to)} failed — ${String(error)}`);
      return { status: 'failed', error: String(error) };
    }
  }

  private async sendWhatsApp(toRaw: string, templateKey: string, vars: Record<string, string | number | null | undefined> | undefined): Promise<SmsResult> {
    if (!this.whatsapp?.isConfigured) {
      return { status: 'skipped', reason: 'WhatsApp is not configured (access token or phone number id missing).' };
    }
    const to = this.toE164(toRaw);
    if (!to) return { status: 'skipped', reason: `"${maskPhone(toRaw)}" is not a valid mobile number.` };
    const params = templateParams(templateKey, vars);
    if (!params) {
      this.logger.warn(`WhatsApp "${templateKey}" not sent: no template or a value is missing.`);
      return { status: 'skipped', reason: `No WhatsApp template values for ${templateKey}.` };
    }
    return this.whatsapp.sendTemplate(to, templateKey, params);
  }
}
