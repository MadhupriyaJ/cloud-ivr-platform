import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Logger,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { TelephonyService } from './telephony.service';
import { TwilioService } from './twilio.service';
import { CreatePhoneNumberDto, UpdatePhoneNumberDto } from './dto/phone-number.dto';
import { EscalationsService } from '../escalations/escalations.service';
import { connectStreamTwiml, dialTwiml, gatherTwiml, sayHangupTwiml, sayLinesRedirectTwiml } from './twiml';
import { DtmfAction, DtmfMenu, INVALID_CHOICE, dtmfAction, menuForCall, menuPromptLines, speechAction } from './dtmf-menu';
import { isRealtimeConfigured } from '../realtime/azure-realtime';
import { promptLines as consentPromptLines, textLines } from './prompts';
import { TelemetryService } from '../../common/telemetry';
import { ConsentDecision, ConsentMethod, RecordingsService, speechConsent } from './recordings.service';
import { dialAnswered, fallbackTwiml, FallbackKind } from './fallback-policy';
import { promptLines } from './prompts';
import { issueStreamToken } from './stream-token';
import { maskPhone } from '../../common/masking';
import { Public, RequirePermissions } from '../auth/auth.decorators';
import { scopedDomainId } from '../auth/domain-scope';
import { Audit } from '../audit/audit.interceptor';

/** Twilio posts form-encoded webhooks; these are the fields we rely on. */
type TwilioVoiceWebhook = {
  CallSid?: string;
  From?: string;
  To?: string;
  Direction?: string;
  CallStatus?: string;
  CallDuration?: string;
  DialCallStatus?: string;
  [key: string]: unknown;
};

@Controller('telephony')
@RequirePermissions('telephony:read')
export class TelephonyController {
  private readonly logger = new Logger(TelephonyController.name);

  constructor(
    private readonly telephony: TelephonyService,
    private readonly twilio: TwilioService,
    private readonly escalations: EscalationsService,
    @Optional() private readonly recordings?: RecordingsService,
    @Optional() private readonly telemetry?: TelemetryService,
  ) {}

  /* ─────────────── Inbound voice webhooks ─────────────── */

  /**
   * Twilio Voice webhook for an inbound call.
   *
   * Point the phone number's "A CALL COMES IN" webhook at:
   *   POST https://<PUBLIC_BASE_URL>/api/telephony/voice/incoming
   *
   * Answers with TwiML that opens a bidirectional media stream to
   * `wss://<host>/telephony/media`, where the realtime model runs the call.
   */
  @Public()
  @Post('voice/incoming')
  @Header('Content-Type', 'text/xml')
  async incomingCall(@Req() request: Request, @Body() body: TwilioVoiceWebhook = {}): Promise<string> {
    this.assertTwilioSignature(request, body);
    try {
      return await this.answerIncoming(request, body);
    } catch (error) {
      // Database or config failure while answering: the caller still reaches a human.
      this.logger.error(`Incoming call ${String(body.CallSid || '')} could not be routed to the AI: ${String(error)}`);
      if (body.CallSid) await this.telephony.markFallback(String(body.CallSid), 'incoming_webhook_error').catch(() => undefined);
      return this.fallbackResponse(request, 'backup', 0, String(body.To || ''));
    }
  }

  private async answerIncoming(request: Request, body: TwilioVoiceWebhook): Promise<string> {
    const base = this.resolveBaseUrl(request);
    this.telephony.rememberBaseUrl(base);

    const callSid = String(body.CallSid || '');
    const from = String(body.From || '');
    const to = String(body.To || '');

    const routing = await this.telephony.resolveInboundNumber(to);
    this.telemetry?.event('calls.incoming', { domain: routing.domainCode });
    this.logger.log(`Inbound call ${callSid} ${maskPhone(from)} → ${to} routed to domain "${routing.domainCode}"`);

    if (callSid) {
      await this.telephony
        .startCall({ callSid, from, to, domainId: routing.domainId, direction: String(body.Direction || 'inbound') })
        .catch((error) => this.logger.warn(`Could not log call session: ${String(error)}`));
    }

    // Recording needs the caller's explicit yes before anything else happens.
    if (routing.phoneNumber?.recordingMode === 'consent_required' && callSid && this.recordings) {
      const call = await this.telephony.getCallBySid(callSid).catch(() => null);
      if (!call?.recordingConsent) return this.consentTwiml(base);
    }
    return this.answerAfterConsent(base, { callSid, from, to, routing });
  }

  private async answerAfterConsent(
    base: string,
    call: { callSid: string; from: string; to: string; routing: Awaited<ReturnType<TelephonyService['resolveInboundNumber']>> },
  ): Promise<string> {
    const { callSid, from, to, routing } = call;
    // Keypad menu first when the line asks for it, or when there is no AI to answer.
    if (routing.phoneNumber?.menuMode === 'menu_first' || !isRealtimeConfigured()) {
      if (!isRealtimeConfigured()) this.logger.warn('Azure realtime is not configured; answering with the keypad menu.');
      return this.menuTwiml(base, await menuForCall(this.telephony, to), 0, routing.greeting);
    }
    return this.streamTwiml(base, { callSid, from, to, domainCode: routing.domainCode, skillGroup: routing.escalationSkillGroup, greeting: routing.greeting });
  }

  /** `<Connect><Stream>` to the AI, with the fallback `<Redirect>` after it. */
  private streamTwiml(
    base: string,
    call: { callSid: string; from: string; to: string; domainCode: string; skillGroup?: string | null; greeting?: string | null; menuIntent?: string },
  ): string {
    // Custom parameters arrive in the stream's `start` event, so the websocket
    // knows which domain to load and who is calling without another lookup.
    return connectStreamTwiml({
      streamUrl: `${base.replace(/^http/, 'ws')}/telephony/media`,
      greeting: call.greeting ?? undefined,
      parameters: {
        domainCode: call.domainCode,
        callSid: call.callSid,
        from: call.from,
        to: call.to,
        skillGroup: call.skillGroup || '',
        menuIntent: call.menuIntent || '',
        // Proves to the media websocket that this stream came from a signed webhook.
        streamToken: call.callSid ? issueStreamToken(call.callSid) : '',
      },
      // Runs only if the backend closes the stream with the caller still on the line.
      fallbackUrl: `${base}/api/telephony/voice/fallback`,
    });
  }

  /* ─────────────── Recording consent ─────────────── */

  private consentTwiml(base: string): string {
    return gatherTwiml({
      lines: consentPromptLines('recordingConsent'),
      actionUrl: `${base}/api/telephony/voice/recording-consent`,
      timeoutUrl: `${base}/api/telephony/voice/recording-consent?timeout=1`,
      timeoutSeconds: 6,
      speech: { language: (process.env.TELEPHONY_MENU_SPEECH_LANGUAGE || 'en-IN').trim(), hints: 'yes, no, sari, illa' },
    });
  }

  /**
   * The caller's answer to the recording question. Only an explicit 1 / "yes"
   * starts a recording; silence, 2 or anything unclear means no recording.
   * 0 is still the emergency key.
   */
  @Public()
  @Post('voice/recording-consent')
  @Header('Content-Type', 'text/xml')
  async recordingConsent(@Req() request: Request, @Query('timeout') timedOut: string, @Body() body: TwilioVoiceWebhook = {}): Promise<string> {
    this.assertTwilioSignature(request, body);
    const base = this.resolveBaseUrl(request);
    const callSid = String(body.CallSid || '');
    const to = String(body.To || '');
    const digits = String(body.Digits || '').trim();

    if (digits === '0') {
      if (callSid) await this.telephony.markEmergency(callSid, 'Caller pressed 0 at the recording question');
      return this.fallbackResponse(request, 'emergency', 0, to);
    }

    let decision: ConsentDecision = 'no_response';
    let method: ConsentMethod = 'timeout';
    if (timedOut !== '1') {
      if (digits) {
        method = 'dtmf';
        decision = digits === '1' ? 'granted' : digits === '2' ? 'declined' : 'no_response';
      } else {
        method = 'speech';
        decision = speechConsent(typeof body.SpeechResult === 'string' ? body.SpeechResult : '') ?? 'no_response';
      }
    }
    if (callSid && this.recordings) {
      await this.recordings
        .recordConsent(callSid, decision, method, `${base}/api/telephony/recording/status`)
        .catch((error) => this.logger.error(`Recording consent for ${callSid} failed: ${String(error)}`));
    }
    const lines = decision === 'granted' ? consentPromptLines('recordingAccepted') : consentPromptLines('recordingDeclined');
    return sayLinesRedirectTwiml(lines, `${base}/api/telephony/voice/continue`);
  }

  /** Continue the call after the consent question (AI or keypad menu). */
  @Public()
  @Post('voice/continue')
  @Header('Content-Type', 'text/xml')
  async continueCall(@Req() request: Request, @Body() body: TwilioVoiceWebhook = {}): Promise<string> {
    this.assertTwilioSignature(request, body);
    const base = this.resolveBaseUrl(request);
    const to = String(body.To || '');
    try {
      const routing = await this.telephony.resolveInboundNumber(to);
      return await this.answerAfterConsent(base, { callSid: String(body.CallSid || ''), from: String(body.From || ''), to, routing });
    } catch (error) {
      this.logger.error(`Could not continue call ${String(body.CallSid || '')}: ${String(error)}`);
      return this.fallbackResponse(request, 'backup', 0, to);
    }
  }

  /** Twilio RecordingStatusCallback. */
  @Public()
  @Post('recording/status')
  @Header('Content-Type', 'text/xml')
  async recordingStatus(@Req() request: Request, @Body() body: TwilioVoiceWebhook = {}): Promise<string> {
    this.assertTwilioSignature(request, body);
    if (this.recordings) {
      await this.recordings
        .onStatus({
          callSid: String(body.CallSid || ''),
          recordingSid: String(body.RecordingSid || ''),
          status: String(body.RecordingStatus || 'unknown'),
          durationSeconds: body.RecordingDuration !== undefined ? Number(body.RecordingDuration) : undefined,
          channels: body.RecordingChannels !== undefined ? Number(body.RecordingChannels) : undefined,
        })
        .catch((error) => this.logger.error(`Recording status update failed: ${String(error)}`));
    }
    return '<?xml version="1.0" encoding="UTF-8"?><Response/>';
  }

  /* ─────────────── Keypad menu (DTMF backup) ─────────────── */

  private menuTwiml(base: string, menu: DtmfMenu, retry: number, announcement?: string | null, prefix: string[] = []): string {
    const lines = [
      ...(announcement && retry === 0 ? textLines({ en: announcement }, ['en']) : []),
      ...textLines(Object.fromEntries(prefix.map((text, index) => [index === 0 ? 'en' : 'ta', text]))),
      ...menuPromptLines(menu, { includeGreeting: retry === 0 }),
    ];
    const hints = menu.options.flatMap((option) => option.keywords ?? []).slice(0, 50).join(', ');
    return gatherTwiml({
      lines,
      actionUrl: `${base}/api/telephony/voice/menu/selection?retry=${retry}`,
      timeoutUrl: `${base}/api/telephony/voice/menu/timeout?retry=${retry}`,
      timeoutSeconds: menu.timeoutSeconds,
      speech: menu.speechFallback
        ? { language: (process.env.TELEPHONY_MENU_SPEECH_LANGUAGE || 'en-IN').trim(), hints }
        : undefined,
    });
  }

  /** Entry point for a menu replay (e.g. from a TwiML redirect). */
  @Public()
  @Post('voice/menu')
  @Header('Content-Type', 'text/xml')
  async menu(@Req() request: Request, @Body() body: TwilioVoiceWebhook = {}): Promise<string> {
    this.assertTwilioSignature(request, body);
    const base = this.resolveBaseUrl(request);
    return this.menuTwiml(base, await menuForCall(this.telephony, String(body.To || '')).catch(() => menuForCall({ mappingFor: async () => null }, '')), 0);
  }

  /** A key (or a spoken word) from the menu. */
  @Public()
  @Post('voice/menu/selection')
  @Header('Content-Type', 'text/xml')
  async menuSelection(
    @Req() request: Request,
    @Query('retry') retryParam: string,
    @Body() body: TwilioVoiceWebhook = {},
  ): Promise<string> {
    this.assertTwilioSignature(request, body);
    const base = this.resolveBaseUrl(request);
    const callSid = String(body.CallSid || '');
    const to = String(body.To || '');
    const retry = Math.max(0, Math.min(Number(retryParam) || 0, 10));
    const menu = await menuForCall(this.telephony, to).catch(() => menuForCall({ mappingFor: async () => null }, ''));

    const digits = String(body.Digits || '').trim();
    const spoken = speechAction(menu, typeof body.SpeechResult === 'string' ? body.SpeechResult : '');
    const chosen: { action: DtmfAction; digit: string } | null = digits
      ? (() => {
          const action = dtmfAction(menu, digits.slice(0, 1));
          return action ? { action, digit: digits.slice(0, 1) } : null;
        })()
      : spoken;

    if (!chosen) return this.menuRetry(base, menu, retry, to, true);
    if (callSid) await this.telephony.recordMenuSelection(callSid, digits ? chosen.digit : `speech:${chosen.digit}`).catch(() => undefined);
    return this.menuOutcome(request, base, chosen.action, { callSid, from: String(body.From || ''), to, menu, retry });
  }

  /** No key pressed. */
  @Public()
  @Post('voice/menu/timeout')
  @Header('Content-Type', 'text/xml')
  async menuTimeout(@Req() request: Request, @Query('retry') retryParam: string, @Body() body: TwilioVoiceWebhook = {}): Promise<string> {
    this.assertTwilioSignature(request, body);
    const base = this.resolveBaseUrl(request);
    const to = String(body.To || '');
    const menu = await menuForCall(this.telephony, to).catch(() => menuForCall({ mappingFor: async () => null }, ''));
    return this.menuRetry(base, menu, Math.max(0, Math.min(Number(retryParam) || 0, 10)), to, false);
  }

  /** Repeat the menu, or after `maxRetries` pass the caller to a person. */
  private async menuRetry(base: string, menu: DtmfMenu, retry: number, to: string, invalid: boolean): Promise<string> {
    if (retry >= menu.maxRetries) {
      return fallbackTwiml({
        kind: 'backup',
        attempt: 0,
        openingPrompt: 'connectingAgent',
        chain: await this.telephony.backupChain(to).catch(() => [] as string[]),
        callerId: this.twilio.callerId || undefined,
        resultUrl: (next) => `${base}/api/telephony/voice/fallback-result?kind=backup&attempt=${next}`,
      });
    }
    return this.menuTwiml(base, menu, retry + 1, null, invalid ? [INVALID_CHOICE.en, INVALID_CHOICE.ta] : []);
  }

  private async menuOutcome(
    request: Request,
    base: string,
    action: DtmfAction,
    call: { callSid: string; from: string; to: string; menu: DtmfMenu; retry: number },
  ): Promise<string> {
    switch (action.type) {
      case 'emergency':
        // Emergency has priority over everything: no AI, straight to the emergency chain.
        if (call.callSid) await this.telephony.markEmergency(call.callSid, 'Caller chose emergency in the keypad menu');
        return this.fallbackResponse(request, 'emergency', 0, call.to);
      case 'human':
        return this.fallbackResponse(request, 'backup', 0, call.to, 'connectingAgent');
      case 'repeat':
        return this.menuTwiml(base, call.menu, Math.min(call.retry + 1, call.menu.maxRetries));
      case 'intent': {
        if (!isRealtimeConfigured()) return this.fallbackResponse(request, 'backup', 0, call.to, 'connectingAgent');
        const routing = await this.telephony.resolveInboundNumber(call.to);
        return this.streamTwiml(base, {
          callSid: call.callSid,
          from: call.from,
          to: call.to,
          domainCode: routing.domainCode,
          skillGroup: routing.escalationSkillGroup,
          menuIntent: action.intent,
        });
      }
    }
  }

  /**
   * Twilio arrives here when the media stream ended but the caller did not
   * hang up: the AI failed (connection, auth, timeout, disconnect) or an
   * emergency was detected and the backend let go of the call on purpose.
   */
  @Public()
  @Post('voice/fallback')
  @Header('Content-Type', 'text/xml')
  async aiFallback(@Req() request: Request, @Body() body: TwilioVoiceWebhook = {}): Promise<string> {
    this.assertTwilioSignature(request, body);
    const callSid = String(body.CallSid || '');
    const state = callSid ? await this.telephony.fallbackStateOf(callSid) : { emergency: false, reason: null };
    if (callSid && !state.reason && !state.emergency) {
      // The stream ended without the bridge recording why (e.g. process restart).
      await this.telephony.markFallback(callSid, 'stream_ended_unexpectedly');
    }
    const kind: FallbackKind = state.emergency ? 'emergency' : 'backup';
    this.logger.warn(`Call ${callSid} left the AI (${state.reason ?? 'unknown'}); routing to ${kind} chain.`);
    return this.fallbackResponse(request, kind, 0, String(body.To || ''));
  }

  /** Result of a fallback `<Dial>`: done if answered, otherwise the next number. */
  @Public()
  @Post('voice/fallback-result')
  @Header('Content-Type', 'text/xml')
  async aiFallbackResult(
    @Req() request: Request,
    @Query('kind') kindParam: string,
    @Query('attempt') attemptParam: string,
    @Body() body: TwilioVoiceWebhook = {},
  ): Promise<string> {
    this.assertTwilioSignature(request, body);
    if (dialAnswered(body.DialCallStatus)) {
      return '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';
    }
    const kind: FallbackKind = kindParam === 'emergency' ? 'emergency' : 'backup';
    const attempt = Math.max(0, Math.min(Number(attemptParam) || 0, 10));
    this.logger.warn(`Fallback ${kind} dial attempt ${attempt} for ${String(body.CallSid || '')}: ${String(body.DialCallStatus || 'unknown')}`);
    return this.fallbackResponse(request, kind, attempt, String(body.To || ''));
  }

  private async fallbackResponse(
    request: Request,
    kind: FallbackKind,
    attempt: number,
    toNumber: string,
    openingPrompt?: 'connectingAgent',
  ): Promise<string> {
    const base = this.resolveBaseUrl(request);
    const chain = await (kind === 'emergency' ? this.telephony.emergencyChain(toNumber) : this.telephony.backupChain(toNumber)).catch(
      () => [] as string[],
    );
    if (kind === 'emergency' && attempt === 0 && !chain.length) {
      this.logger.error('EMERGENCY call with no emergency or backup number configured; caller hears the emergency advice.');
    }
    return fallbackTwiml({
      kind,
      attempt,
      chain,
      callerId: this.twilio.callerId || undefined,
      openingPrompt,
      resultUrl: (next) => `${base}/api/telephony/voice/fallback-result?kind=${kind}&attempt=${next}`,
    });
  }

  /** Call progress events (`completed`, `no-answer`, …) for the call log. */
  @Public()
  @Post('voice/status')
  @Header('Content-Type', 'text/xml')
  async callStatus(@Req() request: Request, @Body() body: TwilioVoiceWebhook = {}): Promise<string> {
    this.assertTwilioSignature(request, body);

    const callSid = String(body.CallSid || '');
    if (callSid) {
      await this.telephony.updateCallStatus({
        callSid,
        status: String(body.CallStatus || 'unknown'),
        durationSeconds: body.CallDuration ? Number(body.CallDuration) : undefined,
      });

      // A caller who hangs up while waiting should not hold an agent slot.
      const call = await this.telephony.getCallBySid(callSid);
      if (call?.conversationId && ['completed', 'canceled', 'failed'].includes(String(body.CallStatus))) {
        const open = await this.escalations.findOpenByConversation(call.conversationId);
        if (open && open.status !== 'accepted') {
          await this.escalations
            .close(open.escalationId, { outcome: 'abandoned', resolutionNotes: 'Caller hung up' })
            .catch(() => undefined);
        }
      }
    }

    return '<?xml version="1.0" encoding="UTF-8"?><Response/>';
  }

  /**
   * TwiML served when a live call is transferred to a human. Twilio fetches
   * this after `TelephonyService.transferCallForEscalation` redirects the call.
   */
  @Public()
  @Post('voice/transfer/:escalationId')
  @Header('Content-Type', 'text/xml')
  async transfer(
    @Req() request: Request,
    @Param('escalationId') escalationId: string,
    @Body() body: TwilioVoiceWebhook = {},
  ): Promise<string> {
    this.assertTwilioSignature(request, body);

    const escalation = await this.escalations.getById(escalationId).catch(() => null);
    if (!escalation) {
      return sayHangupTwiml('Sorry, we could not complete your transfer. Please call again.');
    }

    const base = this.resolveBaseUrl(request);
    if (escalation.skillGroup === 'emergency') {
      // Emergency escalations use the emergency chain, which never ends in silence.
      return sayLinesRedirectTwiml(promptLines('emergencyConnecting'), `${base}/api/telephony/voice/fallback-result?kind=emergency&attempt=0`);
    }

    const target = await this.telephony.resolveTransferTarget(escalation);
    if (!target) {
      this.logger.error(`Escalation ${escalationId} has no reachable transfer target.`);
      await this.escalations
        .markFailed(escalationId, 'No agent phone number configured for transfer')
        .catch(() => undefined);
      return sayHangupTwiml(
        'All of our agents are currently unavailable. We have logged your request and will call you back shortly.',
      );
    }

    await this.escalations.recordTransfer(escalationId, target).catch(() => undefined);

    return dialTwiml({
      target,
      callerId: this.twilio.callerId || undefined,
      announcement: 'Connecting you to an agent now. Please hold.',
      timeoutSeconds: 30,
      actionUrl: `${base}/api/telephony/voice/transfer-result/${escalationId}`,
    });
  }

  /** Same TwiML over GET, since a Twilio redirect may be configured either way. */
  @Public()
  @Get('voice/transfer/:escalationId')
  @Header('Content-Type', 'text/xml')
  async transferViaGet(
    @Req() request: Request,
    @Param('escalationId') escalationId: string,
  ): Promise<string> {
    // A GET carries no form body, so the signature covers the URL alone.
    return this.transfer(request, escalationId, {});
  }

  /** Result of the `<Dial>`: closes the escalation or requeues a missed call. */
  @Public()
  @Post('voice/transfer-result/:escalationId')
  @Header('Content-Type', 'text/xml')
  async transferResult(
    @Req() request: Request,
    @Param('escalationId') escalationId: string,
    @Body() body: TwilioVoiceWebhook,
  ): Promise<string> {
    // This endpoint closes or requeues an escalation, so it must be Twilio.
    this.assertTwilioSignature(request, body);

    const dialStatus = String(body.DialCallStatus || '');
    this.logger.log(`Transfer result for ${escalationId}: ${dialStatus}`);

    if (dialStatus === 'completed' || dialStatus === 'answered') {
      await this.escalations
        .close(escalationId, { outcome: 'resolved', resolutionNotes: 'Handled by agent on live call' })
        .catch(() => undefined);
      return '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';
    }

    // No answer / busy / failed: put it back on the queue for someone else.
    await this.escalations
      .requeue(escalationId, `agent did not answer (${dialStatus || 'unknown'})`)
      .catch(() => undefined);

    return sayHangupTwiml(
      'Our agent is not available right now. Your request has been queued and we will call you back.',
    );
  }

  /* ─────────────── Administration API ─────────────── */

  @Get('numbers')
  async listNumbers() {
    return { items: await this.telephony.listNumbers(scopedDomainId()) };
  }

  @RequirePermissions('telephony:write')
  @Audit({ action: 'telephony.number_create', resourceType: 'phone_number', category: 'admin', idFrom: { response: 'phoneNumberId' } })
  @Post('numbers')
  async createNumber(@Body() payload: CreatePhoneNumberDto) {
    return this.telephony.createNumber(payload);
  }

  @RequirePermissions('telephony:write')
  @Audit({ action: 'telephony.number_update', resourceType: 'phone_number', category: 'admin', idFrom: { param: 'phoneNumberId' } })
  @Patch('numbers/:phoneNumberId')
  async updateNumber(
    @Param('phoneNumberId') phoneNumberId: string,
    @Body() payload: UpdatePhoneNumberDto,
  ) {
    return this.telephony.updateNumber(phoneNumberId, payload);
  }

  @RequirePermissions('telephony:delete')
  @Audit({ action: 'telephony.number_delete', resourceType: 'phone_number', category: 'admin', idFrom: { param: 'phoneNumberId' } })
  @Delete('numbers/:phoneNumberId')
  async deleteNumber(@Param('phoneNumberId') phoneNumberId: string) {
    await this.telephony.deleteNumber(phoneNumberId);
    return { deleted: true };
  }

  @Audit({ action: 'call_log.list', resourceType: 'call_session' })
  @Get('calls')
  async listCalls(@Query('limit') limit?: string) {
    return { items: await this.telephony.listCalls(limit ? Number(limit) : 100, scopedDomainId()) };
  }

  /**
   * Everything the operator needs to wire a number up at the provider, plus a
   * readiness check so misconfiguration is visible before the first real call.
   */
  @Get('config')
  async config(@Req() request: Request) {
    const base = this.resolveBaseUrl(request);
    const numbers = await this.telephony.listNumbers(scopedDomainId()).catch(() => []);
    const emergencyNumberConfigured = Boolean((process.env.TELEPHONY_EMERGENCY_NUMBER || '').trim());
    const backupConfigured = Boolean((process.env.TELEPHONY_FALLBACK_AGENT_NUMBER || '').trim());
    const warnings = [
      !emergencyNumberConfigured && numbers.some((number) => number.isActive && !number.emergencyNumber)
        ? 'No emergency number: set TELEPHONY_EMERGENCY_NUMBER or an emergency number on every active line. Emergency callers would only hear advice to dial the emergency services.'
        : null,
      !backupConfigured && numbers.some((number) => number.isActive && !number.escalationNumber)
        ? 'No backup human number: set TELEPHONY_FALLBACK_AGENT_NUMBER or an escalation number per line, so callers reach a person when the AI fails.'
        : null,
      !isRealtimeConfigured() ? 'Azure realtime is not configured: calls are answered with the keypad menu only.' : null,
      'In the Twilio console, set each number\'s "Primary handler fails" to a TwiML Bin that dials your backup number (see docs/EMERGENCY_FALLBACK.md), so calls still reach a person if this backend is down.',
    ].filter(Boolean);
    return {
      emergencyNumberConfigured,
      aiConfigured: isRealtimeConfigured(),
      warnings,
      provider: 'twilio',
      configured: this.twilio.isConfigured,
      signatureValidation: this.twilio.signatureValidationEnabled,
      publicBaseUrl: base,
      callerId: this.twilio.callerId || null,
      fallbackAgentNumber: (process.env.TELEPHONY_FALLBACK_AGENT_NUMBER || '').trim() || null,
      defaultDomain: (process.env.TELEPHONY_DEFAULT_DOMAIN || 'hospital').trim(),
      webhooks: {
        incomingCall: `${base}/api/telephony/voice/incoming`,
        statusCallback: `${base}/api/telephony/voice/status`,
        mediaStream: `${base.replace(/^http/, 'ws')}/telephony/media`,
      },
      missing: [
        this.twilio.accountSid ? null : 'TWILIO_ACCOUNT_SID',
        this.twilio.authToken ? null : 'TWILIO_AUTH_TOKEN',
        process.env.PUBLIC_BASE_URL ? null : 'PUBLIC_BASE_URL',
        process.env.AZURE_OPENAI_API_KEY ? null : 'AZURE_OPENAI_API_KEY',
        process.env.AZURE_OPENAI_ENDPOINT ? null : 'AZURE_OPENAI_ENDPOINT',
        process.env.AZURE_OPENAI_DEPLOYMENT ? null : 'AZURE_OPENAI_DEPLOYMENT',
      ].filter(Boolean),
    };
  }

  /* ─────────────── Helpers ─────────────── */

  private resolveBaseUrl(request: Request): string {
    const forwardedProto = (request.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0];
    const protocol = forwardedProto || request.protocol || 'https';
    const host = (request.headers['x-forwarded-host'] as string | undefined) || request.get('host') || '';
    return this.twilio.publicBaseUrl(host, protocol);
  }

  /**
   * Twilio signs each webhook against the exact URL it called. Rejecting
   * unsigned requests stops anyone who guesses the URL from driving calls
   * (or racking up transfer charges) through this backend.
   */
  private assertTwilioSignature(request: Request, body: Record<string, unknown>): void {
    if (!this.twilio.signatureValidationEnabled) {
      return;
    }

    const base = this.resolveBaseUrl(request);
    const url = `${base}${request.originalUrl}`;
    const valid = this.twilio.validateSignature({
      signature: request.headers['x-twilio-signature'] as string | undefined,
      url,
      params: body ?? {},
    });

    if (!valid) {
      this.logger.warn(`Rejected webhook with invalid Twilio signature: ${url}`);
      throw new ForbiddenException('Invalid Twilio signature');
    }
  }
}
