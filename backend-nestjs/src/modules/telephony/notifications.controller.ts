import { Body, Controller, ForbiddenException, Get, Header, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { IsBoolean, IsOptional } from 'class-validator';
import { RemindersService, reminderSettings } from '../hospital/reminders.service';
import { TwilioService } from './twilio.service';
import { Public, RequirePermissions } from '../auth/auth.decorators';
import { escapeXml, gatherTwiml, sayLinesHangupTwiml } from './twiml';
import { textLines } from './prompts';
import { TelephonyService } from './telephony.service';
import { fallbackTwiml } from './fallback-policy';
import { WhatsAppService, providerRef } from '../notifications/whatsapp.service';
import { SmsService } from '../notifications/sms.service';

class PreferencesDto {
  @IsOptional() @IsBoolean() smsOptIn?: boolean;
  @IsOptional() @IsBoolean() voiceOptIn?: boolean;
}

/**
 * Appointment reminders: staff view and controls, plus the Twilio callbacks
 * for delivery receipts, inbound STOP/START and reminder calls.
 */
@Controller('notifications')
@RequirePermissions('notifications:read')
export class NotificationsController {
  constructor(
    private readonly reminders: RemindersService,
    private readonly twilio: TwilioService,
    private readonly telephony: TelephonyService,
    private readonly whatsapp: WhatsAppService,
    private readonly messaging: SmsService,
  ) {
    // Reminder calls are placed through Twilio; RemindersService lives in the hospital module.
    this.reminders.useVoiceCaller(async (to, notificationId) => {
      const base = this.telephony.baseUrl();
      if (!base) return { ok: false, error: 'PUBLIC_BASE_URL is not set.' };
      return this.twilio.placeCall(to, `${base}/api/notifications/voice/reminder/${notificationId}`, `${base}/api/notifications/voice/status`);
    });
  }

  @Get()
  async list(@Query('status') status?: string, @Query('limit') limit?: string) {
    return { items: await this.reminders.list({ status: status || undefined, limit: limit ? Number(limit) : undefined }) };
  }

  @Get('settings')
  settings() {
    const settings = reminderSettings();
    return {
      ...settings,
      channel: this.messaging.channel,
      whatsappConfigured: this.whatsapp.isConfigured,
      smsConfigured: Boolean(process.env.TWILIO_ACCOUNT_SID && (process.env.TWILIO_SMS_FROM || process.env.TWILIO_CALLER_ID)),
      requireDlt: (process.env.SMS_REQUIRE_DLT || '').trim().toLowerCase() === 'true',
      dltTemplateConfigured: Boolean((process.env.NOTIFY_DLT_TEMPLATE_APPOINTMENT_REMINDER || '').trim()),
    };
  }

  /** Run the reminder sweep now (also runs every REMINDER_SWEEP_MINUTES when enabled). */
  @Post('run')
  @RequirePermissions('notifications:write')
  async run() {
    return this.reminders.tick();
  }

  @Patch('preferences/:patientId')
  @RequirePermissions('patients:write')
  @HttpCode(204)
  async preferences(@Param('patientId', ParseUUIDPipe) patientId: string, @Body() body: PreferencesDto) {
    await this.reminders.setPreferences(patientId, body);
  }

  /* ─────────────── WhatsApp webhook (Meta-signed, no staff token) ─────────────── */

  /** Webhook setup in the Meta app: Meta sends the verify token and expects the challenge back. */
  @Public()
  @Get('whatsapp/webhook')
  @Header('Content-Type', 'text/plain')
  whatsappVerify(@Query('hub.mode') mode = '', @Query('hub.verify_token') token = '', @Query('hub.challenge') challenge = '') {
    const echo = this.whatsapp.verifySubscription(mode, token, challenge);
    if (echo === null) throw new ForbiddenException('Verify token does not match.');
    return echo;
  }

  /** Delivery receipts and patient replies (STOP / START). Only Meta-signed requests are read. */
  @Public()
  @Post('whatsapp/webhook')
  @HttpCode(200)
  async whatsappEvents(@Req() request: Request & { rawBody?: Buffer }, @Body() body: any = {}) {
    if (!this.whatsapp.isSignedByMeta(request.rawBody, request.headers['x-hub-signature-256'] as string | undefined)) {
      throw new ForbiddenException('Invalid signature.');
    }
    for (const entry of Array.isArray(body?.entry) ? body.entry : []) {
      for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
        const value = change?.value ?? {};
        for (const status of Array.isArray(value.statuses) ? value.statuses : []) {
          // read implies delivered; sent is already recorded when the API accepted it.
          const state = status?.status === 'read' ? 'delivered' : String(status?.status || '');
          if (state === 'delivered' || state === 'failed') {
            await this.reminders.onDeliveryStatus(providerRef(String(status.id || '')), state, status?.errors?.[0]?.code ? String(status.errors[0].code) : undefined);
          }
        }
        for (const message of Array.isArray(value.messages) ? value.messages : []) {
          // WhatsApp sends the number without "+"; a reply may be typed text or a quick-reply button.
          const from = message?.from ? `+${String(message.from).replace(/\D/g, '')}` : '';
          const text = message?.type === 'text' ? message.text?.body : message?.type === 'button' ? message.button?.text : null;
          if (from && text) await this.reminders.onInboundSms(from, String(text));
        }
      }
    }
    return { ok: true };
  }

  /* ─────────────── Twilio callbacks (signed, no staff token) ─────────────── */

  @Public()
  @Post('sms/status')
  @Header('Content-Type', 'text/xml')
  async smsStatus(@Req() request: Request, @Body() body: Record<string, unknown> = {}) {
    this.twilio.assertWebhook(request as any, body);
    await this.reminders.onDeliveryStatus(String(body.MessageSid || body.SmsSid || ''), String(body.MessageStatus || body.SmsStatus || ''), body.ErrorCode ? String(body.ErrorCode) : undefined);
    return '<?xml version="1.0" encoding="UTF-8"?><Response/>';
  }

  /** Point the number's "A message comes in" webhook here for STOP / START. */
  @Public()
  @Post('sms/inbound')
  @Header('Content-Type', 'text/xml')
  async smsInbound(@Req() request: Request, @Body() body: Record<string, unknown> = {}) {
    this.twilio.assertWebhook(request as any, body);
    const intent = await this.reminders.onInboundSms(String(body.From || ''), String(body.Body || ''));
    const reply =
      intent === 'stop'
        ? 'You will no longer receive appointment reminders. Reply START to receive them again.'
        : intent === 'start'
          ? 'Appointment reminders are on again. Reply STOP to stop them.'
          : null;
    return `<?xml version="1.0" encoding="UTF-8"?><Response>${reply ? `<Message>${escapeXml(reply)}</Message>` : ''}</Response>`;
  }

  @Public()
  @Post('voice/status')
  @Header('Content-Type', 'text/xml')
  async voiceStatus(@Req() request: Request, @Body() body: Record<string, unknown> = {}) {
    this.twilio.assertWebhook(request as any, body);
    await this.reminders.onDeliveryStatus(String(body.CallSid || ''), String(body.CallStatus || ''));
    return '<?xml version="1.0" encoding="UTF-8"?><Response/>';
  }

  /** TwiML for an answered reminder call: the reminder, then 1 = repeat, 9 = reception. */
  @Public()
  @Post('voice/reminder/:notificationId')
  @Header('Content-Type', 'text/xml')
  async reminderCall(@Req() request: Request, @Param('notificationId', ParseUUIDPipe) notificationId: string, @Body() body: Record<string, unknown> = {}) {
    this.twilio.assertWebhook(request as any, body);
    const item = await this.reminders.reminderForCall(notificationId);
    if (!item || String(body.AnsweredBy || '').startsWith('machine')) {
      // Voicemail: leave nothing personal on a machine.
      return sayLinesHangupTwiml(textLines({ en: 'This is a message from the hospital. Please call us back. Thank you.', ta: 'இது மருத்துவமனையிலிருந்து வரும் செய்தி. தயவுசெய்து எங்களைத் திரும்ப அழைக்கவும். நன்றி.' }));
    }
    const base = this.telephony.baseUrl();
    return gatherTwiml({
      lines: textLines({
        en: `${item.body ?? ''} Press 1 to hear this again. Press 9 to speak to our staff.`,
        ta: 'உங்கள் மருத்துவர் சந்திப்பு பற்றிய நினைவூட்டல். மீண்டும் கேட்க 1, ஊழியருடன் பேச 9 ஐ அழுத்தவும்.',
      }),
      actionUrl: `${base}/api/notifications/voice/reminder/${notificationId}/key`,
      timeoutUrl: `${base}/api/notifications/voice/reminder/${notificationId}/key?timeout=1`,
      timeoutSeconds: 6,
    });
  }

  @Public()
  @Post('voice/reminder/:notificationId/key')
  @Header('Content-Type', 'text/xml')
  async reminderKey(
    @Req() request: Request,
    @Param('notificationId', ParseUUIDPipe) notificationId: string,
    @Query('timeout') timeout: string,
    @Body() body: Record<string, unknown> = {},
  ) {
    this.twilio.assertWebhook(request as any, body);
    const digit = String(body.Digits || '');
    if (timeout !== '1' && digit === '1') return this.reminderCall(request, notificationId, { ...body, AnsweredBy: 'human' });
    if (timeout !== '1' && digit === '9') {
      const base = this.telephony.baseUrl();
      return fallbackTwiml({
        kind: 'backup',
        attempt: 0,
        openingPrompt: 'connectingAgent',
        chain: await this.telephony.backupChain(String(body.From || '')).catch(() => [] as string[]),
        callerId: this.twilio.callerId || undefined,
        resultUrl: (next) => `${base}/api/telephony/voice/fallback-result?kind=backup&attempt=${next}`,
      });
    }
    return sayLinesHangupTwiml(textLines({ en: 'Thank you. Goodbye.', ta: 'நன்றி. வணக்கம்.' }));
  }
}
