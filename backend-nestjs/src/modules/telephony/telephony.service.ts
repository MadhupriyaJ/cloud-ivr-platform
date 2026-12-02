import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { parseMenu } from './dtmf-menu';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PhoneNumberEntity } from './phone-number.entity';
import { CallSessionEntity } from './call-session.entity';
import { CreatePhoneNumberDto, UpdatePhoneNumberDto } from './dto/phone-number.dto';
import { TwilioService } from './twilio.service';
import { DomainService } from '../domains/domain.service';
import { AgentsService } from '../agents/agents.service';
import { EscalationEventsService } from '../escalations/escalation-events.service';
import type { EscalationEntity } from '../escalations/escalation.entity';
import { buildChain } from './fallback-policy';
import { AuditService } from '../audit/audit.service';
import { TelemetryService } from '../../common/telemetry';

/** In-process view of calls that left (or are leaving) the AI; mirrored to CallSessions. */
type CallFallbackState = { emergency: boolean; reason: string | null; at: number };

export type ResolvedInboundNumber = {
  phoneNumber: PhoneNumberEntity | null;
  domainCode: string;
  domainId: string | null;
  /** Optional pre-stream announcement; the assistant does the real welcome. */
  greeting: string | null;
  escalationNumber: string | null;
  escalationSkillGroup: string | null;
};

/**
 * Owns the phone side of the platform: which number belongs to which IVR
 * domain, the per-call log, and the live transfer that fires when an
 * escalation is raised on a phone call.
 */
@Injectable()
export class TelephonyService implements OnModuleInit {
  private readonly logger = new Logger(TelephonyService.name);

  /** Base URL captured from the first inbound webhook, used by later transfers. */
  private lastKnownBaseUrl = '';

  /**
   * Fallback / emergency flags by CallSid. Kept in memory as well as in the
   * database so routing still works if the database is the thing that failed.
   */
  private readonly fallbackState = new Map<string, CallFallbackState>();

  constructor(
    @InjectRepository(PhoneNumberEntity)
    private readonly phoneNumbers: Repository<PhoneNumberEntity>,
    @InjectRepository(CallSessionEntity)
    private readonly callSessions: Repository<CallSessionEntity>,
    private readonly twilio: TwilioService,
    private readonly domainService: DomainService,
    private readonly agentsService: AgentsService,
    private readonly events: EscalationEventsService,
    private readonly audit: AuditService,
    @Optional() private readonly telemetry?: TelemetryService,
  ) {}

  onModuleInit(): void {
    // A phone escalation is only real once the caller is actually moved to a
    // human, so the transfer is driven off the escalation lifecycle events.
    this.events.on('escalation.assigned', (event) => {
      // An emergency call is already being dialled to the emergency team;
      // assigning an agent must not pull it away.
      if (event.escalation?.callSid && !this.fallbackState.get(event.escalation.callSid)?.emergency) {
        void this.transferCallForEscalation(event.escalation).catch((error) =>
          this.logger.error(`Live transfer failed: ${String(error)}`),
        );
      }
    });
  }

  /* ─────────────── Phone number administration ─────────────── */

  /** Numbers of one domain (null = all). */
  async listNumbers(domainId: string | null = null): Promise<PhoneNumberEntity[]> {
    return this.phoneNumbers.find({ where: domainId ? { domainId } : {}, order: { createdAt: 'DESC' } });
  }

  async createNumber(payload: CreatePhoneNumberDto): Promise<PhoneNumberEntity> {
    assertValidMenu(payload.dtmfMenuJson);
    const entity = this.phoneNumbers.create({
      ...payload,
      phoneNumber: normalizeNumber(payload.phoneNumber),
      provider: payload.provider ?? 'twilio',
      isActive: payload.isActive ?? true,
    });
    return this.phoneNumbers.save(entity);
  }

  async updateNumber(phoneNumberId: string, payload: UpdatePhoneNumberDto): Promise<PhoneNumberEntity> {
    const entity = await this.phoneNumbers.findOne({ where: { phoneNumberId } });
    if (!entity) {
      throw new NotFoundException(`Phone number ${phoneNumberId} not found`);
    }
    assertValidMenu(payload.dtmfMenuJson);
    Object.assign(entity, payload);
    if (payload.phoneNumber) {
      entity.phoneNumber = normalizeNumber(payload.phoneNumber);
    }
    return this.phoneNumbers.save(entity);
  }

  async deleteNumber(phoneNumberId: string): Promise<void> {
    await this.phoneNumbers.delete({ phoneNumberId });
  }

  /**
   * Work out which IVR domain answers a given inbound number.
   *
   * Falls back to TELEPHONY_DEFAULT_DOMAIN so a freshly provisioned number
   * still reaches a working IVR before it has been mapped in the UI.
   */
  async resolveInboundNumber(toNumber: string): Promise<ResolvedInboundNumber> {
    const normalized = normalizeNumber(toNumber);
    const mapping = normalized
      ? await this.phoneNumbers.findOne({ where: { phoneNumber: normalized, isActive: true } })
      : null;

    const fallbackCode = (process.env.TELEPHONY_DEFAULT_DOMAIN || 'hospital').trim();

    if (!mapping) {
      const domain = await this.domainService.getByCode(fallbackCode).catch(() => null);
      this.logger.warn(
        `No phone number mapping for ${normalized || '(unknown)'}; falling back to domain "${fallbackCode}"`,
      );
      return {
        phoneNumber: null,
        domainCode: domain?.domainCode ?? fallbackCode,
        domainId: domain?.domainId ?? null,
        // The realtime assistant speaks the welcome itself, in the caller's
        // language(s); a TwiML <Say> here would greet twice, in English only.
        greeting: null,
        escalationNumber: (process.env.TELEPHONY_FALLBACK_AGENT_NUMBER || '').trim() || null,
        escalationSkillGroup: null,
      };
    }

    const domain = await this.domainService.getById(mapping.domainId).catch(() => null);

    return {
      phoneNumber: mapping,
      domainCode: domain?.domainCode ?? fallbackCode,
      domainId: mapping.domainId,
      // Only an explicit per-number announcement (e.g. a recording notice) is
      // played by Twilio before the assistant takes over.
      greeting: mapping.greetingOverride || null,
      escalationNumber:
        mapping.escalationNumber || (process.env.TELEPHONY_FALLBACK_AGENT_NUMBER || '').trim() || null,
      escalationSkillGroup: mapping.escalationSkillGroup,
    };
  }

  /* ─────────────── Call log ─────────────── */

  async startCall(input: {
    callSid: string;
    from?: string;
    to?: string;
    domainId?: string | null;
    direction?: string;
  }): Promise<CallSessionEntity> {
    const existing = await this.callSessions.findOne({ where: { callSid: input.callSid } });
    if (existing) {
      return existing;
    }

    const entity = this.callSessions.create({
      callSid: input.callSid,
      fromNumber: input.from ?? null,
      toNumber: input.to ?? null,
      domainId: input.domainId ?? null,
      direction: input.direction ?? 'inbound',
      callStatus: 'in-progress',
      startedAt: new Date(),
      answeredAt: new Date(),
      conversationId: null,
      escalationId: null,
      endedAt: null,
      durationSeconds: null,
      hangupCause: null,
    });
    return this.callSessions.save(entity);
  }

  async recordMenuSelection(callSid: string, selection: string): Promise<void> {
    await this.callSessions.update({ callSid }, { menuSelection: selection.slice(0, 20) });
  }

  async attachConversation(callSid: string, conversationId: string): Promise<void> {
    await this.callSessions.update({ callSid }, { conversationId });
  }

  async attachEscalation(callSid: string, escalationId: string): Promise<void> {
    await this.callSessions.update({ callSid }, { escalationId });
  }

  async updateCallStatus(input: {
    callSid: string;
    status: string;
    durationSeconds?: number;
    hangupCause?: string;
  }): Promise<void> {
    const call = await this.callSessions.findOne({ where: { callSid: input.callSid } });
    if (!call) {
      return;
    }

    call.callStatus = input.status;
    if (['completed', 'busy', 'failed', 'no-answer', 'canceled'].includes(input.status)) {
      call.endedAt = call.endedAt ?? new Date();
      call.durationSeconds =
        input.durationSeconds ??
        Math.max(0, Math.round((call.endedAt.getTime() - call.startedAt.getTime()) / 1000));
      call.hangupCause = input.hangupCause ?? input.status;
      if (input.status === 'completed' && call.durationSeconds !== null) this.telemetry?.metric('calls.duration_s', call.durationSeconds);
    }
    await this.callSessions.save(call);
  }

  async listCalls(limit = 100, domainId: string | null = null): Promise<CallSessionEntity[]> {
    return this.callSessions.find({
      where: domainId ? { domainId } : {},
      order: { startedAt: 'DESC' },
      take: Math.min(Math.max(limit, 1), 500),
    });
  }

  async getCallBySid(callSid: string): Promise<CallSessionEntity | null> {
    return this.callSessions.findOne({ where: { callSid } });
  }

  /* ─────────────── AI failure / emergency state ─────────────── */

  /**
   * Flag a call as an emergency before its media stream is closed. The
   * fallback webhook Twilio calls next reads this and dials the emergency
   * chain. Returns false when the call was already flagged (idempotent).
   */
  async markEmergency(callSid: string, reason: string): Promise<boolean> {
    const current = this.fallbackState.get(callSid);
    if (current?.emergency) return false;
    this.fallbackState.set(callSid, { emergency: true, reason: current?.reason ?? reason, at: Date.now() });
    this.pruneFallbackState();
    await this.callSessions
      .update({ callSid }, { isEmergency: true, emergencyRoutedAt: new Date(), fallbackReason: current?.reason ?? reason, fallbackAt: new Date() })
      .catch((error) => this.logger.error(`Could not persist emergency flag for ${callSid}: ${String(error)}`));
    this.telemetry?.event('calls.emergency', { reason: reason.slice(0, 40) });
    this.audit.record({ action: 'call.emergency_routed', resourceType: 'call_session', resourceId: callSid, category: 'call', actor: { type: 'system', id: 'telephony' }, metadata: { reason } });
    return true;
  }

  /** Record why the AI let go of a call (first reason wins). */
  async markFallback(callSid: string, reason: string): Promise<void> {
    const current = this.fallbackState.get(callSid);
    if (current?.reason) return;
    this.fallbackState.set(callSid, { emergency: current?.emergency ?? false, reason, at: Date.now() });
    this.pruneFallbackState();
    await this.callSessions
      .update({ callSid }, { fallbackReason: reason, fallbackAt: new Date() })
      .catch((error) => this.logger.error(`Could not persist fallback reason for ${callSid}: ${String(error)}`));
    this.telemetry?.event('calls.ai_fallback', { reason });
    this.audit.record({ action: 'call.ai_fallback', resourceType: 'call_session', resourceId: callSid, category: 'call', outcome: 'failure', actor: { type: 'system', id: 'telephony' }, metadata: { reason } });
  }

  /** Memory first, then the call log. */
  async fallbackStateOf(callSid: string): Promise<{ emergency: boolean; reason: string | null }> {
    const memory = this.fallbackState.get(callSid);
    if (memory) return { emergency: memory.emergency, reason: memory.reason };
    const call = await this.getCallBySid(callSid).catch(() => null);
    return { emergency: Boolean(call?.isEmergency), reason: call?.fallbackReason ?? null };
  }

  private pruneFallbackState(): void {
    if (this.fallbackState.size < 2000) return;
    const cutoff = Date.now() - 6 * 3600_000;
    for (const [sid, state] of this.fallbackState) if (state.at < cutoff) this.fallbackState.delete(sid);
  }

  /**
   * Numbers to try for an emergency on the line `toNumber`: the line's
   * emergency number, the global emergency number, then the human backups.
   */
  async emergencyChain(toNumber: string | null | undefined): Promise<string[]> {
    const mapping = await this.mappingFor(toNumber);
    return buildChain(
      [
        mapping?.emergencyNumber,
        process.env.TELEPHONY_EMERGENCY_NUMBER,
        mapping?.escalationNumber,
        process.env.TELEPHONY_FALLBACK_AGENT_NUMBER,
        process.env.TELEPHONY_BACKUP_SUPPORT_NUMBER,
      ],
      normalizeNumber,
    );
  }

  /** Human numbers to try when the AI is unavailable. */
  async backupChain(toNumber: string | null | undefined): Promise<string[]> {
    const mapping = await this.mappingFor(toNumber);
    return buildChain(
      [mapping?.escalationNumber, process.env.TELEPHONY_FALLBACK_AGENT_NUMBER, process.env.TELEPHONY_BACKUP_SUPPORT_NUMBER],
      normalizeNumber,
    );
  }

  async mappingFor(toNumber: string | null | undefined): Promise<PhoneNumberEntity | null> {
    const normalized = normalizeNumber(toNumber);
    if (!normalized) return null;
    return this.phoneNumbers.findOne({ where: { phoneNumber: normalized } }).catch(() => null);
  }

  /* ─────────────── Live transfer ─────────────── */

  rememberBaseUrl(baseUrl: string): void {
    if (baseUrl) {
      this.lastKnownBaseUrl = baseUrl.replace(/\/+$/, '');
    }
  }

  baseUrl(): string {
    return this.twilio.publicBaseUrl() || this.lastKnownBaseUrl;
  }

  /**
   * Decide which number a caller should be transferred to: the assigned agent's
   * direct dial first, then the number-level fallback, then the global one.
   */
  async resolveTransferTarget(escalation: EscalationEntity): Promise<string | null> {
    if (escalation.assignedAgentId) {
      const agent = await this.agentsService.getById(escalation.assignedAgentId).catch(() => null);
      if (agent?.phoneNumber) {
        return normalizeNumber(agent.phoneNumber);
      }
    }

    const call = escalation.callSid ? await this.getCallBySid(escalation.callSid) : null;
    if (call?.toNumber) {
      const mapping = await this.phoneNumbers.findOne({
        where: { phoneNumber: normalizeNumber(call.toNumber) },
      });
      if (mapping?.escalationNumber) {
        return normalizeNumber(mapping.escalationNumber);
      }
    }

    const globalFallback = (process.env.TELEPHONY_FALLBACK_AGENT_NUMBER || '').trim();
    return globalFallback ? normalizeNumber(globalFallback) : null;
  }

  /**
   * Move a live call off the AI stream and onto a human.
   *
   * Twilio is told to fetch fresh TwiML for the call; that TwiML (served by
   * `GET/POST /api/telephony/voice/transfer/:escalationId`) performs the
   * `<Dial>`. Doing it this way means the transfer works even though the call
   * is currently parked inside a `<Connect><Stream>`.
   */
  async transferCallForEscalation(escalation: EscalationEntity): Promise<boolean> {
    if (!escalation.callSid) {
      return false;
    }

    const base = this.baseUrl();
    if (!base) {
      this.logger.error(
        'Cannot transfer call: PUBLIC_BASE_URL is not set and no inbound webhook has been seen yet.',
      );
      return false;
    }

    await this.attachEscalation(escalation.callSid, escalation.escalationId).catch(() => undefined);

    const twimlUrl = `${base}/api/telephony/voice/transfer/${escalation.escalationId}`;
    return this.twilio.redirectCall(escalation.callSid, twimlUrl);
  }
}

/** Reject a keypad menu the call flow could not use. */
function assertValidMenu(json: string | null | undefined): void {
  if (!json) return;
  const { problems } = parseMenu(json);
  if (problems.length) throw new BadRequestException({ statusCode: 400, message: problems });
}

/** Normalize to E.164-ish: keep a leading +, strip spaces and separators. */
export function normalizeNumber(value?: string | null): string {
  if (!value) return '';
  const trimmed = String(value).trim();
  const digits = trimmed.replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) {
    return `+${digits.slice(1).replace(/\D/g, '')}`;
  }
  return digits.replace(/\D/g, '');
}
