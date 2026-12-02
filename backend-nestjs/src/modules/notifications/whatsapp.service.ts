import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { TelemetryService } from '../../common/telemetry';
import { maskPhone } from '../../common/masking';
import { MESSAGE_TEMPLATES, MessageKey } from './notification-templates';

export type WhatsAppResult =
  | { status: 'sent'; sid: string; to: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; error: string };

/**
 * Outbound WhatsApp template messages through Meta's WhatsApp Cloud API.
 *
 * Env:
 *   WHATSAPP_ACCESS_TOKEN       system-user token with whatsapp_business_messaging
 *   WHATSAPP_PHONE_NUMBER_ID    the sender number's id (WhatsApp Manager → API setup)
 *   WHATSAPP_API_VERSION        Graph API version, default v21.0
 *   WHATSAPP_TEMPLATE_LANGUAGE  language code the templates were approved in, default en
 *   WHATSAPP_TEMPLATE_<KEY>     template name for a message key (default: the key)
 *   WHATSAPP_APP_SECRET         app secret, to check webhook signatures
 *   WHATSAPP_VERIFY_TOKEN       any secret string, typed into the webhook setup
 *
 * Never throws, like SmsService: a message is a courtesy after a booking.
 */
@Injectable()
export class WhatsAppService {
  private readonly logger = new Logger(WhatsAppService.name);

  constructor(@Optional() private readonly telemetry?: TelemetryService) {}

  private get config() {
    return {
      token: (process.env.WHATSAPP_ACCESS_TOKEN || '').trim(),
      phoneNumberId: (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim(),
      version: (process.env.WHATSAPP_API_VERSION || 'v21.0').trim(),
      language: (process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en').trim(),
    };
  }

  get isConfigured(): boolean {
    const { token, phoneNumberId } = this.config;
    return Boolean(token && phoneNumberId);
  }

  templateName(key: string): string {
    return (process.env[`WHATSAPP_TEMPLATE_${key.toUpperCase()}`] || key).trim();
  }

  /** Send template `key` with its ordered values to an E.164 number. */
  async sendTemplate(to: string, key: string, params: string[]): Promise<WhatsAppResult> {
    if (!this.isConfigured) {
      return { status: 'skipped', reason: 'WhatsApp is not configured (access token or phone number id missing).' };
    }
    const spec = MESSAGE_TEMPLATES[key as MessageKey];
    if (!spec) return { status: 'skipped', reason: `No WhatsApp template is defined for "${key}".` };

    const { token, phoneNumberId, version, language } = this.config;
    const components: Array<Record<string, unknown>> = [
      { type: 'body', parameters: params.map((text) => ({ type: 'text', text })) },
    ];
    // Authentication templates carry the code again on their "Copy code" button.
    if (spec.category === 'AUTHENTICATION') {
      components.push({ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: params[0] }] });
    }

    try {
      const response = await fetch(`https://graph.facebook.com/${version}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: to.replace(/^\+/, ''),
          type: 'template',
          template: { name: this.templateName(key), language: { code: language }, components },
        }),
      });
      const payload: any = await response.json().catch(() => ({}));
      const id = payload?.messages?.[0]?.id;
      if (!response.ok || !id) {
        const error = `WhatsApp ${response.status}: ${payload?.error?.error_data?.details || payload?.error?.message || 'send failed'}`;
        this.telemetry?.event('whatsapp.failure', { status: response.status, code: payload?.error?.code });
        this.logger.warn(`WhatsApp "${key}" to ${maskPhone(to)} failed — ${error}`);
        return { status: 'failed', error };
      }
      this.logger.log(`WhatsApp "${key}" sent to ${maskPhone(to)}`);
      return { status: 'sent', sid: providerRef(String(id)), to };
    } catch (error) {
      this.logger.warn(`WhatsApp "${key}" to ${maskPhone(to)} failed — ${String(error)}`);
      return { status: 'failed', error: String(error) };
    }
  }

  /** Webhook setup handshake (GET): echo the challenge when the token matches. */
  verifySubscription(mode: string, token: string, challenge: string): string | null {
    const expected = (process.env.WHATSAPP_VERIFY_TOKEN || '').trim();
    return mode === 'subscribe' && expected && safeEqual(token, expected) ? challenge : null;
  }

  /**
   * Is this webhook POST really from Meta? X-Hub-Signature-256 is an HMAC of the
   * raw body with the app secret. Without WHATSAPP_APP_SECRET every POST is refused.
   */
  isSignedByMeta(rawBody: Buffer | string | undefined, signature: string | undefined): boolean {
    const secret = (process.env.WHATSAPP_APP_SECRET || '').trim();
    if (!secret || !rawBody || !signature?.startsWith('sha256=')) return false;
    const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
    return safeEqual(signature, expected);
  }
}

/**
 * WhatsApp message ids can be longer than NotificationLog.ProviderSid (64);
 * long ones are stored hashed, and status updates are looked up the same way.
 */
export function providerRef(id: string): string {
  return id.length <= 64 ? id : `wa:${createHash('sha256').update(id).digest('hex').slice(0, 60)}`;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
