import { Injectable, Logger, Optional } from '@nestjs/common';
import { RealtimeService } from '../realtime/realtime.service';
import { EscalationsService } from '../escalations/escalations.service';
import { EscalationDetectorService } from '../escalations/escalation-detector.service';
import { TelephonyService } from './telephony.service';
import {
  AssistantPlayback,
  ESCALATE_TO_HUMAN_TOOL,
  RealtimeToolRunner,
  buildAzureRealtimeConnection,
  buildResponseCreate,
  buildSessionUpdate,
  classifyRealtimeEvent,
  buildInstructionsUpdate,
  followUpInstructions,
  turnDetectionFor,
} from '../realtime/azure-realtime';
import { CallLanguageState, languageReminder, replyLanguageDirective, transcriptionLanguageHint } from '../realtime/language-policy';
import { DomainToolkitRegistry } from '../toolkits/domain-toolkit.registry';
import type { DomainToolkit } from '../realtime/domain-toolkit';
import { verifyStreamToken } from './stream-token';
import { AiFailure, classifyHandshakeFailure } from './fallback-policy';
import { maskPhone } from '../../common/masking';
import { dtmfAction, DtmfMenu, menuForCall } from './dtmf-menu';
import { TelemetryService } from '../../common/telemetry';

const { WebSocket } = require('ws');

type TwilioStreamStart = {
  streamSid: string;
  callSid?: string;
  customParameters?: Record<string, string>;
};

type CallContext = {
  callSid: string;
  streamSid: string;
  domainCode: string;
  from: string;
  to: string;
  skillGroup?: string;
  conversationId?: string;
  fallbackMessage: string;
  escalationMessage: string;
  fallbackStreak: number;
  turnCount: number;
  escalating: boolean;
  /** Emergency routing started; nothing else may move the call. */
  emergencyRouted: boolean;
  /** Consecutive tool calls that failed for system reasons (bad tool, exception). */
  toolFailures: number;
  transcriptionFailures: number;
  /** Keypad option chosen in a menu-first IVR before the AI took over. */
  menuIntent?: string;
  menu?: DtmfMenu;
  /** Close the stream so Twilio continues with the fallback TwiML (set per connection). */
  handOff?: (reason: string) => Promise<void>;
  /** Twilio stream clock (ms) of the latest inbound frame. */
  latestMediaTimestamp: number;
  /** Stream clock when the current assistant item started playing. */
  itemStartTimestamp: number;
  /** Marks sent after assistant audio and not yet echoed back by Twilio = audio still playing. */
  pendingMarks: number;
};

/** Thrown when the Azure socket cannot be opened. */
class RealtimeConnectError extends Error {
  constructor(readonly reason: AiFailure, readonly retry: boolean, message: string) {
    super(message);
  }
}

/** Overridable for deployments with slow links. */
function connectTimeoutMs(): number {
  const value = Number(process.env.REALTIME_CONNECT_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 1000 ? value : 8000;
}

function maxCallSeconds(): number {
  const value = Number(process.env.MAX_CALL_SECONDS);
  return Number.isFinite(value) && value >= 60 ? value : 1800;
}

const MAX_TOOL_FAILURES = 3;

/**
 * Bridges a Twilio Media Stream to the Azure OpenAI realtime API.
 *
 * Twilio sends 8 kHz G.711 μ-law base64 frames; the realtime session is
 * configured with the same codec in both directions, so audio is relayed
 * without transcoding. Everything else here is about turning the call into
 * platform state: conversation messages, escalation triggers, call log.
 *
 * Failure rule: whenever the AI cannot keep the call (cannot connect, times
 * out, drops mid-call) or must not keep it (emergency), the bridge records
 * why and closes the media stream. Twilio then follows the `<Redirect>` in
 * the call's TwiML to /voice/fallback, which dials people — so a caller is
 * never left in silence waiting for the AI to recover.
 */
@Injectable()
export class TelephonyBridgeService {
  private readonly logger = new Logger(TelephonyBridgeService.name);

  constructor(
    private readonly realtimeService: RealtimeService,
    private readonly telephonyService: TelephonyService,
    private readonly escalationsService: EscalationsService,
    private readonly detector: EscalationDetectorService,
    private readonly toolkits: DomainToolkitRegistry,
    @Optional() private readonly telemetry?: TelemetryService,
  ) {}

  /** The industry toolkit (hospital, bank, ...) of each live call, by client id. */
  private readonly callToolkits = new Map<string, DomainToolkit>();

  /**
   * Handle one Twilio media-stream websocket for the lifetime of a call.
   * `clientId` is the internal session key used by RealtimeService.
   */
  async handleConnection(twilioWs: any, clientId: string, query: URLSearchParams): Promise<void> {
    let realtimeWs: any = null;
    let context: CallContext | null = null;
    let assistantText = '';
    let closed = false;
    /** We closed the stream on purpose so Twilio continues with the fallback TwiML. */
    let handedOff = false;
    let maxDurationTimer: NodeJS.Timeout | null = null;

    let counted = false;
    const closeAll = () => {
      if (closed) return;
      closed = true;
      if (counted) this.telemetry?.gauge('calls.active', -1);
      if (maxDurationTimer) clearTimeout(maxDurationTimer);
      safeClose(realtimeWs);
      safeClose(twilioWs);
      this.callToolkits.get(clientId)?.endSession(clientId);
      this.callToolkits.delete(clientId);
      void this.realtimeService.unregisterClient(clientId);
      // Hung up while still waiting in the queue. Assigned escalations are
      // left alone: the stream also ends when the call is transferred.
      if (context?.conversationId && !handedOff) {
        void this.escalationsService
          .abandonIfUnanswered(context.conversationId, 'Caller hung up while waiting for an agent.', {
            includeAssigned: false,
          })
          .catch(() => undefined);
      }
    };

    /** The AI side is gone: record why and let Twilio move the caller to a person. */
    const handOff = async (reason: string) => {
      if (closed || !context) return;
      handedOff = true;
      this.logger.error(
        JSON.stringify({ event: 'call.ai_fallback', callSid: context.callSid, reason, emergency: context.emergencyRouted }),
      );
      await this.telephonyService.markFallback(context.callSid, reason).catch(() => undefined);
      closeAll();
    };

    // Without this the process dies on a mid-call socket error.
    twilioWs.on('error', (error: any) => {
      this.logger.error(`Twilio media stream error [${clientId}]: ${error?.message || error}`);
      closeAll();
    });

    twilioWs.on('close', () => {
      if (context?.callSid && !handedOff) {
        void this.telephonyService
          .updateCallStatus({ callSid: context.callSid, status: 'completed' })
          .catch(() => undefined);
      }
      closeAll();
    });

    twilioWs.on('message', async (raw: any) => {
      let message: any;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }

      switch (message.event) {
        case 'start': {
          const start: TwilioStreamStart = message.start || {};
          const params = start.customParameters || {};
          const streamCallSid = start.callSid || params.callSid || '';
          if (!verifyStreamToken(streamCallSid, params.streamToken)) {
            // Not started by our incoming-call webhook: no Azure session, no DB rows.
            this.logger.warn(`Rejected media stream without a valid stream token [${clientId}]`);
            closeAll();
            return;
          }
          context = {
            callSid: streamCallSid,
            streamSid: start.streamSid,
            domainCode: (params.domainCode || query.get('domain') || 'hospital').toLowerCase(),
            from: params.from || query.get('from') || '',
            to: params.to || query.get('to') || '',
            skillGroup: params.skillGroup || undefined,
            menuIntent: params.menuIntent || undefined,
            fallbackMessage: '',
            escalationMessage: '',
            fallbackStreak: 0,
            turnCount: 0,
            escalating: false,
            emergencyRouted: false,
            toolFailures: 0,
            transcriptionFailures: 0,
            latestMediaTimestamp: 0,
            itemStartTimestamp: 0,
            pendingMarks: 0,
          };
          const call = context;
          call.handOff = handOff;

          this.logger.log(`Media stream started for call ${call.callSid} (domain: ${call.domainCode})`);
          counted = true;
          this.telemetry?.gauge('calls.active', +1);

          // A call that never ends is handed to a person rather than cut off.
          maxDurationTimer = setTimeout(() => {
            void this.escalateNow(clientId, call, {
              reason: `Call exceeded ${Math.round(maxCallSeconds() / 60)} minutes with the assistant`,
              priority: 'normal',
            });
          }, maxCallSeconds() * 1000);
          maxDurationTimer.unref?.();

          call.menu = await menuForCall(this.telephonyService, call.to).catch(() => undefined);

          try {
            realtimeWs = await this.openRealtimeSession(clientId, call, twilioWs, {
              onAssistantDelta: (delta) => {
                assistantText += delta;
              },
              onResponseDone: async () => {
                const text = assistantText.trim();
                assistantText = '';
                if (!text) return;

                await this.realtimeService.recordAssistantText(clientId, text).catch(() => undefined);

                // Repeated "I can't help with that" is itself an escalation signal.
                call.fallbackStreak = this.detector.isFallbackReply(text, call.fallbackMessage)
                  ? call.fallbackStreak + 1
                  : 0;
                await this.maybeEscalate(clientId, call, '');
              },
              onCallerTranscript: async (transcript) => {
                call.turnCount += 1;
                call.transcriptionFailures = 0;
                await this.realtimeService.recordCallerText(clientId, transcript).catch(() => undefined);
                await this.maybeEscalate(clientId, call, transcript);
              },
              onEscalationTool: async (args) => {
                const emergency = String((args as Record<string, unknown>).emergency) === 'true';
                await this.escalateNow(clientId, call, {
                  reason: args.reason || 'Assistant requested human handover',
                  priority: emergency ? 'urgent' : (args.priority as any) || 'high',
                  summary: args.summary,
                  skillGroup: emergency ? 'emergency' : undefined,
                });
                // The model closes the turn gracefully while Twilio redirects.
                return { status: 'transferring', message: 'Caller is being connected to a person.' };
              },
              onAiLost: (reason) => handOff(reason),
              isClosed: () => closed,
            });
          } catch (error) {
            const reason = error instanceof RealtimeConnectError ? error.reason : 'session_start_failed';
            this.telemetry?.event('ai.realtime_failure', { reason });
            this.logger.error(`Could not start realtime session for call ${call.callSid}: ${String((error as Error)?.message || error)}`);
            await handOff(reason);
          }
          return;
        }

        case 'media': {
          const timestamp = Number(message.media?.timestamp);
          if (context && Number.isFinite(timestamp)) context.latestMediaTimestamp = timestamp;
          const payload = message.media?.payload;
          if (payload && realtimeWs?.readyState === WebSocket.OPEN) {
            sendJson(realtimeWs, { type: 'input_audio_buffer.append', audio: payload });
          }
          return;
        }

        case 'dtmf': {
          // Keypad press during the AI conversation (bidirectional streams).
          if (!context) return;
          const digit = String(message.dtmf?.digit ?? '');
          await this.handleDigit(clientId, context, digit, realtimeWs);
          return;
        }

        case 'mark': {
          // Twilio finished playing the audio before this mark.
          if (context && context.pendingMarks > 0) context.pendingMarks -= 1;
          return;
        }

        case 'stop': {
          this.logger.log(`Media stream stopped for call ${context?.callSid ?? clientId}`);
          closeAll();
          return;
        }

        default:
          return;
      }
    });
  }

  /**
   * Open the Azure socket, with a timeout. Network / server errors get one
   * retry; auth and configuration errors do not (they will not fix
   * themselves in half a second, and the caller is waiting).
   */
  private async connectRealtime(callSid: string): Promise<any> {
    const attempt = () =>
      new Promise<any>((resolve, reject) => {
        let connection: { url: string; headers: Record<string, string> };
        try {
          connection = buildAzureRealtimeConnection();
        } catch (error) {
          reject(new RealtimeConnectError('ai_not_configured', false, String((error as Error).message)));
          return;
        }
        const ws = new WebSocket(connection.url, { headers: connection.headers });
        let settled = false;
        const finish = (error: RealtimeConnectError | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) {
            safeClose(ws);
            reject(error);
          } else {
            resolve(ws);
          }
        };
        const timer = setTimeout(
          () => finish(new RealtimeConnectError('ai_connect_timeout', false, `no answer within ${connectTimeoutMs()} ms`)),
          connectTimeoutMs(),
        );
        ws.on('open', () => finish(null));
        ws.on('unexpected-response', (_request: any, response: any) => {
          const failure = classifyHandshakeFailure(response?.statusCode);
          finish(new RealtimeConnectError(failure.reason, failure.retry, `HTTP ${response?.statusCode}`));
        });
        ws.on('error', (error: any) => {
          const failure = classifyHandshakeFailure(undefined, error?.message);
          finish(new RealtimeConnectError(failure.reason, failure.retry, String(error?.message || error)));
        });
      });

    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof RealtimeConnectError) || !error.retry) throw error;
      this.logger.warn(`Azure realtime connect failed for ${callSid} (${error.message}); retrying once.`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      return attempt();
    }
  }

  /** Open the Azure realtime socket configured for telephony-grade audio. */
  private async openRealtimeSession(
    clientId: string,
    context: CallContext,
    twilioWs: any,
    handlers: {
      onAssistantDelta: (delta: string) => void;
      onResponseDone: () => Promise<void>;
      onCallerTranscript: (transcript: string) => Promise<void>;
      onEscalationTool: (args: Record<string, string>) => Promise<Record<string, unknown>>;
      onAiLost: (reason: AiFailure) => Promise<void>;
      isClosed: () => boolean;
    },
  ): Promise<any> {
    const started = await this.realtimeService.startSession(clientId, {
      domainCode: context.domainCode,
      customerIdentifier: context.from || undefined,
      channelType: 'phone',
    });

    context.conversationId = started.session.conversationId;
    context.fallbackMessage = started.fallbackMessage;
    context.escalationMessage = started.escalationMessage;

    await this.telephonyService
      .attachConversation(context.callSid, started.session.conversationId)
      .catch(() => undefined);

    // The line's industry decides the tools (hospital: bookings, bank:
    // balances and cards); every line can escalate to a person.
    const toolkit = this.toolkits.forDomain(started);
    if (toolkit) {
      toolkit.startSession(clientId, {
        callerPhone: context.from,
        conversationId: started.session.conversationId,
        organizationName: started.organizationName,
        domainId: started.session.domainId,
      });
      this.callToolkits.set(clientId, toolkit);
    }
    const tools = toolkit ? [...toolkit.definitions(), ESCALATE_TO_HUMAN_TOOL] : [ESCALATE_TO_HUMAN_TOOL];
    const allowedTools = new Set(tools.map((tool) => tool.name));
    const directory = toolkit
      ? await toolkit.directoryContext(clientId)
      : { instructions: '', vocabulary: '' };
    const menuHint = context.menuIntent
      ? `The caller chose "${context.menuIntent}" from the keypad menu before you answered; start by helping with that.`
      : '';
    const baseInstructions = [
      started.instructions,
      toolkit ? toolkit.instructions() : '',
      directory.instructions,
      'When you cannot help or the caller asks for a person, call the escalate_to_human function instead of only apologising.',
      toolkit?.industry === 'banking'
        ? 'If the caller reports fraud, money taken without their consent, or a threat to their safety, call escalate_to_human with priority urgent right after any card block they asked for.'
        : 'If the caller describes a medical emergency (chest pain, trouble breathing, unconscious, heavy bleeding, stroke signs, suicide risk), call escalate_to_human with emergency true immediately, without asking more questions.',
      'The caller is on a phone call; their caller ID is known to the system, so do not ask for their number unless verification fails.',
      'The caller can also press keys: 0 for emergency, 9 for a person.',
      menuHint,
      languageReminder(),
    ]
      .filter(Boolean)
      .join(' ');
    // English until the caller clearly speaks Tamil (see CallLanguageState).
    const languageState = new CallLanguageState(started.defaultLanguage, started.supportedLanguages);
    let instructions = `${baseInstructions} ${replyLanguageDirective(languageState.current)}`;

    const vocabulary = directory.vocabulary;

    const connectStarted = Date.now();
    const realtimeWs = await this.connectRealtime(context.callSid);
    this.telemetry?.metric('ai.connect_ms', Date.now() - connectStarted);
    /** Caller stopped speaking → first assistant audio: what the caller experiences as delay. */
    let speechStoppedAt = 0;
    // The caller may have hung up while we were connecting.
    if (handlers.isClosed()) {
      safeClose(realtimeWs);
      return null;
    }
    // 8 kHz G.711 μ-law = 8 bytes per millisecond of speech.
    const playback = new AssistantPlayback(8);

    const toolRunner = new RealtimeToolRunner(
      (event) => sendJson(realtimeWs, event),
      async (name, args) => {
        if (!allowedTools.has(name)) {
          // The model invented a tool: count it as a system failure.
          this.logger.warn(JSON.stringify({ event: 'call.invalid_tool', callSid: context.callSid, tool: String(name).slice(0, 60) }));
          await this.noteToolFailure(clientId, context);
          return { ok: false, error: 'Unknown tool. Use only the tools you were given.' };
        }
        if (name === ESCALATE_TO_HUMAN_TOOL.name) return handlers.onEscalationTool(args);
        const result = toolkit ? await toolkit.execute(clientId, name, args) : { ok: false, error: `Unknown tool ${name}.` };
        if (result?.system_error) await this.noteToolFailure(clientId, context);
        else context.toolFailures = 0;
        return result;
      },
      (name, error) => {
        this.logger.error(`Tool ${name} failed on call ${context.callSid}: ${String(error)}`);
        void this.noteToolFailure(clientId, context);
      },
      () => followUpInstructions(instructions, languageState.current),
    );

    realtimeWs.on('error', (error: any) => {
      this.logger.error(`Azure realtime error on call ${context.callSid}: ${error?.message || error}`);
    });

    // Azure dropped the session mid-call: hand the caller to a person rather
    // than leave them in silence (or reconnect into a conversation the model
    // no longer remembers).
    realtimeWs.on('close', (code: number) => {
      if (handlers.isClosed()) return;
      this.telemetry?.event('ai.realtime_failure', { reason: 'ai_disconnected', code });
      this.logger.warn(`Azure realtime closed on call ${context.callSid} (code ${code})`);
      void handlers.onAiLost('ai_disconnected');
    });

    sendJson(
      realtimeWs,
      buildSessionUpdate({
        // Telephony audio is 8 kHz G.711 μ-law in both directions.
        codec: 'g711_ulaw',
        voice: started.voice,
        instructions,
        turnDetection: turnDetectionFor('phone'),
        tools,
        transcriptionLanguage: transcriptionLanguageHint(started.supportedLanguages),
        transcriptionPrompt: vocabulary,
      }),
    );
    sendJson(realtimeWs, buildResponseCreate(started.greetingInstruction));

    realtimeWs.on('message', async (raw: any) => {
      let event: any;
      try {
        event = JSON.parse(raw.toString());
      } catch {
        return;
      }

      switch (classifyRealtimeEvent(event.type)) {
        case 'assistant_audio':
          if (event.delta) {
            if (playback.onAudioDelta(event.item_id, event.delta)) {
              context.itemStartTimestamp = context.latestMediaTimestamp;
              if (speechStoppedAt) {
                this.telemetry?.metric('ai.response_latency_ms', Date.now() - speechStoppedAt);
                speechStoppedAt = 0;
              }
            }
            sendJson(twilioWs, {
              event: 'media',
              streamSid: context.streamSid,
              media: { payload: event.delta },
            });
            // Twilio echoes the mark once everything before it has played.
            sendJson(twilioWs, { event: 'mark', streamSid: context.streamSid, mark: { name: 'assistant' } });
            context.pendingMarks += 1;
          }
          return;

        case 'caller_speech_started': {
          // Barge-in: the service has cancelled its reply. Drop what Twilio
          // still has buffered and cut the model's copy of the reply to what
          // the caller actually heard.
          toolRunner.onCallerInterrupted();
          // Lets bookings, card blocks etc. require a "yes" from a later caller turn.
          this.callToolkits.get(clientId)?.noteCallerTurn(clientId);
          if (context.pendingMarks > 0) {
            const heardMs = context.latestMediaTimestamp - context.itemStartTimestamp;
            const truncate = playback.interrupt(heardMs);
            if (truncate) sendJson(realtimeWs, truncate);
            sendJson(twilioWs, { event: 'clear', streamSid: context.streamSid });
            context.pendingMarks = 0;
          }
          return;
        }

        case 'caller_speech_stopped':
          speechStoppedAt = Date.now();
          return;

        case 'caller_transcript_failed':
          this.telemetry?.event('speech.transcription_failure');
          // The model still hears the audio; only the staff transcript is lost.
          context.transcriptionFailures += 1;
          this.logger.warn(
            `Caller transcription failed on call ${context.callSid} (${context.transcriptionFailures} in a row): ${event.error?.code || event.error?.message || 'unknown'}`,
          );
          return;

        case 'assistant_text':
          if (event.delta) handlers.onAssistantDelta(event.delta);
          return;

        case 'response_created':
          toolRunner.onResponseCreated();
          return;

        case 'response_done':
          toolRunner.onResponseDone();
          await handlers.onResponseDone();
          return;

        case 'caller_transcript':
          if (event.transcript) {
            {
              const switched = languageState.observe(String(event.transcript));
              if (switched.changed) {
                instructions = `${baseInstructions} ${replyLanguageDirective(switched.language)}`;
                sendJson(realtimeWs, buildInstructionsUpdate(instructions));
                this.logger.log(`Call ${context.callSid} reply language is now ${switched.language}`);
              }
            }
            await handlers.onCallerTranscript(String(event.transcript));
          }
          return;

        case 'function_call':
          this.logger.log(`Call ${context.callSid} tool: ${event.name}`);
          await toolRunner.onFunctionCall(event);
          return;

        case 'error':
          this.logger.error(
            `Realtime API error on call ${context.callSid}: ${event.error?.message || 'unknown'}`,
          );
          return;

        default:
          return;
      }
    });

    return realtimeWs;
  }

  /** Three system-level tool failures in a row: the caller goes to a person. */
  private async noteToolFailure(clientId: string, context: CallContext): Promise<void> {
    context.toolFailures += 1;
    if (context.toolFailures >= MAX_TOOL_FAILURES) {
      await this.escalateNow(clientId, context, {
        reason: `Hospital system errors on ${context.toolFailures} requests in a row`,
        priority: 'high',
      });
    }
  }

  /** A key pressed during the AI conversation. */
  private async handleDigit(clientId: string, context: CallContext, digit: string, realtimeWs: any): Promise<void> {
    const action = dtmfAction(context.menu, digit);
    if (!action) return;
    this.logger.log(`Call ${context.callSid} pressed ${digit} (${action.type})`);
    await this.telephonyService.recordMenuSelection(context.callSid, digit).catch(() => undefined);
    if (action.type === 'emergency') {
      await this.escalateNow(clientId, context, { reason: 'Caller pressed the emergency key', priority: 'urgent', skillGroup: 'emergency' });
      return;
    }
    if (action.type === 'human') {
      await this.escalateNow(clientId, context, { reason: 'Caller pressed the key for a person', priority: 'high' });
      return;
    }
    if (action.type === 'intent' && realtimeWs?.readyState === WebSocket.OPEN) {
      // Tell the assistant what the caller chose and let it continue in their language.
      sendJson(realtimeWs, { type: 'response.cancel' });
      sendJson(realtimeWs, {
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: `[The caller pressed ${digit} on the keypad: ${action.intent}. Help with that now.]` }],
        },
      });
      sendJson(realtimeWs, { type: 'response.create' });
    }
  }

  /** Run the rule-based detector and escalate if it fires. */
  private async maybeEscalate(
    clientId: string,
    context: CallContext,
    utterance: string,
  ): Promise<void> {
    // An emergency in the words overrides an escalation already in progress.
    if (context.escalating && !utterance) return;

    const trigger = this.detector.evaluate(utterance, {
      fallbackStreak: context.fallbackStreak,
      turnCount: context.turnCount,
    });
    if (!trigger.shouldEscalate) return;
    if (context.escalating && trigger.skillGroup !== 'emergency') return;

    await this.escalateNow(clientId, context, {
      reason: trigger.reason,
      priority: trigger.priority,
      skillGroup: trigger.skillGroup,
    });
  }

  /**
   * Create the escalation for this call. The actual phone transfer is driven by
   * `TelephonyService`, which listens for `escalation.assigned` — so a call is
   * only moved once a specific agent has been picked.
   *
   * Emergencies are different: they never wait for an agent (see routeEmergency).
   */
  private async escalateNow(
    clientId: string,
    context: CallContext,
    input: { reason: string; priority?: string; skillGroup?: string; summary?: string },
  ): Promise<void> {
    if (input.skillGroup === 'emergency') {
      await this.routeEmergency(context, input);
      return;
    }
    if (context.escalating || context.emergencyRouted || !context.conversationId) return;
    context.escalating = true;

    try {
      const escalation = await this.escalationsService.create({
        conversationId: context.conversationId,
        escalationReason: input.reason.slice(0, 255),
        priority: (input.priority as any) ?? 'high',
        channel: 'phone_transfer',
        skillGroup: input.skillGroup ?? context.skillGroup,
        callerIdentifier: context.from,
        callSid: context.callSid,
        contextSummary: input.summary,
      });

      this.logger.log(
        `Escalation ${escalation.escalationId} raised on call ${context.callSid} (${escalation.status})`,
      );

      // Queued with nobody free: transfer to the number-level fallback so the
      // caller still reaches a person instead of listening to the IVR loop.
      if (escalation.status === 'queued') {
        const target = await this.telephonyService.resolveTransferTarget(escalation);
        if (target) {
          await this.telephonyService.transferCallForEscalation(escalation);
        } else {
          this.logger.warn(
            `Escalation ${escalation.escalationId} queued with no transfer target; caller stays with the IVR.`,
          );
          context.escalating = false;
        }
      }
    } catch (error) {
      this.logger.error(`Failed to escalate call ${context.callSid}: ${String(error)}`);
      context.escalating = false;
    }
  }

  /**
   * Emergency: flag the call, record an urgent escalation (bounded wait so a
   * slow database cannot hold the caller), then close the AI stream. Twilio
   * follows the fallback `<Redirect>` and the controller dials the emergency
   * chain. No Twilio REST call is needed, so this works even if the REST
   * credentials or API are unavailable.
   */
  private async routeEmergency(context: CallContext, input: { reason: string; summary?: string }): Promise<void> {
    if (context.emergencyRouted) return;
    context.emergencyRouted = true;
    context.escalating = true;
    this.logger.error(
      JSON.stringify({ event: 'call.emergency', callSid: context.callSid, caller: maskPhone(context.from), reason: input.reason }),
    );

    await this.telephonyService.markEmergency(context.callSid, input.reason.slice(0, 80));

    if (context.conversationId) {
      const record = this.escalationsService
        .create({
          conversationId: context.conversationId,
          escalationReason: input.reason.slice(0, 255),
          priority: 'urgent',
          channel: 'phone_transfer',
          skillGroup: 'emergency',
          callerIdentifier: context.from,
          callSid: context.callSid,
          contextSummary: input.summary,
        })
        .then((escalation) => this.escalationsService.recordTransfer(escalation.escalationId, 'emergency_chain'))
        .catch((error) => this.logger.error(`Emergency escalation record failed for ${context.callSid}: ${String(error)}`));
      await Promise.race([record, new Promise((resolve) => setTimeout(resolve, 1500))]);
    }

    // Ending the stream hands the call to the fallback TwiML (emergency chain).
    await context.handOff?.('emergency');
  }
}

/* ─────────────── helpers ─────────────── */

function sendJson(ws: any, data: object): void {
  try {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  } catch {
    // A dead socket during teardown is expected; nothing to recover.
  }
}

function safeClose(ws: any): void {
  try {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      ws.close();
    }
  } catch {
    // ignore
  }
}
