// Must stay the first import: Application Insights instruments modules as they load.
import './instrument';
import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { AppModule } from './app.module';
import { RealtimeService } from './modules/realtime/realtime.service';
import { TelephonyBridgeService } from './modules/telephony/telephony-bridge.service';
import { EscalationEventsService } from './modules/escalations/escalation-events.service';
import { EscalationsService } from './modules/escalations/escalations.service';
import { EscalationDetectorService } from './modules/escalations/escalation-detector.service';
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
} from './modules/realtime/azure-realtime';
import {
  CallLanguageState,
  languageReminder,
  replyLanguageDirective,
  transcriptionLanguageHint,
} from './modules/realtime/language-policy';
import { DomainToolkitRegistry } from './modules/toolkits/domain-toolkit.registry';
import { PhoneOtpService } from './modules/verification/phone-otp.service';
import type { DomainToolkit } from './modules/realtime/domain-toolkit';
import { AuthService } from './modules/auth/auth.service';
import type { Permission } from './modules/auth/permissions';
import { requestContextMiddleware } from './common/request-context';
import { corsOriginCheck, securityHeaders } from './common/http-security';
import { JsonLogger, TelemetryService, useJsonLogs } from './common/telemetry';
import { TelemetryExceptionFilter } from './common/health.controller';

const { WebSocket, WebSocketServer } = require('ws');

/** Websocket paths this process serves directly (socket.io handles its own). */
const WS_PATH_STUDIO = '/ws';
const WS_PATH_AGENT_DESK = '/ws/agent-desk';
const WS_PATH_TELEPHONY = '/telephony/media';
/** engine.io transport path; the Nest socket.io gateway handles these itself. */
const WS_PATH_SOCKET_IO = '/socket.io';

/** Safely send a JSON message to a WebSocket if it's still open */
function safeSend(ws: any, data: object): boolean {
  try {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
      return true;
    }
  } catch (err) {
    console.error('safeSend failed:', err);
  }
  return false;
}

/** Safely close a WebSocket if it's still open */
function safeClose(ws: any, code?: number, reason?: string): void {
  try {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      ws.close(code, reason);
    }
  } catch (err) {
    console.error('safeClose failed:', err);
  }
}

async function bootstrap() {
  // rawBody: webhook signatures (WhatsApp X-Hub-Signature-256) are computed over the exact bytes received.
  const app = await NestFactory.create(AppModule, { rawBody: true, ...(useJsonLogs() ? { logger: new JsonLogger() } : {}) });
  const port = Number(process.env.PORT || 8010);
  const host = process.env.HOST || '0.0.0.0';
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );
  // Same-origin by default (the backend serves the admin app). Other origins
  // must be listed in CORS_ALLOWED_ORIGINS.
  app.enableCors({
    origin: corsOriginCheck(),
    credentials: true,
  });
  app.use(securityHeaders);
  app.use(requestContextMiddleware);
  app.useGlobalFilters(new TelemetryExceptionFilter(app.get(HttpAdapterHost).httpAdapter, app.get(TelemetryService)));

  const realtimeService = app.get(RealtimeService);
  const telephonyBridge = app.get(TelephonyBridgeService);
  const escalationEvents = app.get(EscalationEventsService);
  const escalationsService = app.get(EscalationsService);
  // Hospital, banking, ...: the tools of the called domain's industry.
  const toolkits = app.get(DomainToolkitRegistry);
  const phoneOtp = app.get(PhoneOtpService);
  const escalationDetector = app.get(EscalationDetectorService);
  const auth = app.get(AuthService);
  const httpServer = app.getHttpServer();

  /** Staff websockets need a one-time ticket from POST /api/auth/ws-ticket. */
  const STAFF_SOCKETS: Record<string, { purpose: string; permissions: Permission[] }> = {
    [WS_PATH_STUDIO]: { purpose: 'ivr_test', permissions: ['ivr_test:use'] },
    [WS_PATH_AGENT_DESK]: { purpose: 'agent_desk', permissions: ['escalations:read'] },
  };

  const studioWss = new WebSocketServer({ noServer: true });
  const agentDeskWss = new WebSocketServer({ noServer: true });
  const telephonyWss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (request: any, socket: any, head: any) => {
    const url = new URL(request.url || '/', 'http://localhost');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    const target =
      pathname === WS_PATH_STUDIO
        ? studioWss
        : pathname === WS_PATH_AGENT_DESK
          ? agentDeskWss
          : pathname === WS_PATH_TELEPHONY
            ? telephonyWss
            : null;

    if (!target) {
      // socket.io handshakes arrive on its transport path (/socket.io/...), not
      // on the gateway's namespace, and engine.io installs its own upgrade
      // listener. Leave those alone — destroying them here, as this handler
      // used to, killed every socket.io connection before it was established.
      if (!pathname.startsWith(WS_PATH_SOCKET_IO)) {
        socket.destroy();
      }
      return;
    }

    const staff = STAFF_SOCKETS[pathname];
    const accept = (principal?: unknown) =>
      target.handleUpgrade(request, socket, head, (ws: any) => {
        request.principal = principal;
        target.emit('connection', ws, request);
      });

    if (!staff) {
      // Twilio media stream: authenticated by the signed stream token that the
      // (signature-checked) incoming-call webhook put in the TwiML.
      accept();
      return;
    }

    void auth
      .consumeWsTicket(url.searchParams.get('ticket'), staff.purpose, staff.permissions)
      .then((principal) => {
        if (!principal) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        accept(principal);
      })
      .catch(() => socket.destroy());
  });

  /* ───────────────────────── Browser IVR studio ───────────────────────── */

  studioWss.on('connection', async (ws: any, request: any) => {
    const clientId = randomUUID();
    const url = new URL(request.url || '/', 'http://localhost');
    const domainCode = (url.searchParams.get('domain') || 'general').trim().toLowerCase();
    let realtimeWs: any = null;
    let assistantText = '';
    let conversationId: string | null = null;
    let languageState: CallLanguageState | null = null;
    // 24 kHz PCM16 = 48 bytes per millisecond of speech.
    const playback = new AssistantPlayback(48);
    const signals = { fallbackStreak: 0, turnCount: 0, fallbackMessage: '' };
    let toolkit: DomainToolkit | null = null;
    // Test mode (no SMS/WhatsApp provider, not production): show this call's verification code on the page.
    const stopDevOtp = phoneOtp.onDevCode((event) => {
      if (conversationId && event.conversationId === conversationId) safeSend(ws, { type: 'dev_otp', mobile: event.mobile, code: event.code });
    });

    // ── CRITICAL: Add error handler on client ws immediately ──
    // Without this, any error on the client WebSocket (e.g., invalid close
    // code from a proxy) causes an unhandled 'error' event that crashes
    // the entire Node.js process.
    ws.on('error', (error: any) => {
      console.error(`Client WS error [${clientId}]:`, error?.message || error);
      safeClose(realtimeWs);
    });

    /** One escalation per conversation; the service returns the open one on repeats. */
    const raiseEscalation = async (input: {
      reason: string;
      priority?: string;
      summary?: string;
      skillGroup?: string;
    }) => {
      const escalation = await escalationsService.create({
        conversationId: conversationId!,
        escalationReason: input.reason.slice(0, 255),
        priority: ['low', 'normal', 'high', 'urgent'].includes(String(input.priority))
          ? (input.priority as any)
          : 'high',
        channel: 'queue',
        skillGroup: input.skillGroup,
        contextSummary: input.summary,
      });
      safeSend(ws, { type: 'escalated', escalationId: escalation.escalationId, status: escalation.status });
      return escalation;
    };

    try {
      // Staff test only their own domain's IVR; the super admin any.
      const started = await realtimeService.startSession(clientId, {
        domainCode,
        allowedDomainId: request?.principal?.domainId ?? null,
      });
      conversationId = started.session.conversationId;
      signals.fallbackMessage = started.fallbackMessage;
      const { url: realtimeUrl, headers } = buildAzureRealtimeConnection();

      // The domain's industry decides the tools (hospital: bookings, bank:
      // balances and cards); every domain can escalate to a person.
      toolkit = toolkits.forDomain(started);
      if (toolkit) {
        toolkit.startSession(clientId, {
          conversationId: started.session.conversationId,
          organizationName: started.organizationName,
          domainId: started.session.domainId,
        });
      }
      const tools = toolkit
        ? [...toolkit.definitions(), ESCALATE_TO_HUMAN_TOOL]
        : [ESCALATE_TO_HUMAN_TOOL];
      const directory = toolkit
        ? await toolkit.directoryContext(clientId)
        : { instructions: '', vocabulary: '' };
      const baseInstructions = [
        started.instructions,
        toolkit ? toolkit.instructions() : '',
        directory.instructions,
        'When the caller asks for a person or you cannot help, call escalate_to_human.',
        languageReminder(),
      ]
        .filter(Boolean)
        .join(' ');
      // English until the caller clearly speaks Tamil (see CallLanguageState).
      const callLanguage = new CallLanguageState(started.defaultLanguage, started.supportedLanguages);
      languageState = callLanguage;
      let instructions = `${baseInstructions} ${replyLanguageDirective(callLanguage.current)}`;
      const vocabulary = directory.vocabulary;

      realtimeWs = new WebSocket(realtimeUrl, {
        headers,
      });

      const toolRunner = new RealtimeToolRunner(
        (event) => safeSend(realtimeWs, event),
        async (name, args) => {
          // Lets the browser show what the assistant is doing.
          safeSend(ws, { type: 'tool_call', name });
          if (name !== ESCALATE_TO_HUMAN_TOOL.name) {
            const result = toolkit
              ? await toolkit.execute(clientId, name, args)
              : { ok: false, error: `Unknown tool ${name}.` };
            safeSend(ws, { type: 'tool_result', name, result });
            return result;
          }
          const escalation = await raiseEscalation({
            reason: String(args.reason || 'Assistant requested human handover'),
            priority: args.priority,
            summary: args.summary,
          });
          return {
            status: escalation.status,
            message:
              'A staff member has been notified and will call the caller back shortly. Tell the caller this.',
          };
        },
        (name, error) => console.error(`Tool ${name} failed [${clientId}]:`, error),
        () => followUpInstructions(instructions, callLanguage.current),
      );

      // ── CRITICAL: Attach error handler IMMEDIATELY after creating the
      // Azure WebSocket, BEFORE the 'open' event fires. This prevents
      // unhandled 'error' events from crashing the process when Azure
      // OpenAI is unreachable or returns invalid frames. ──
      realtimeWs.on('error', (error: any) => {
        console.error(`Azure OpenAI realtime websocket error [${clientId}]:`, error?.message || error);
        safeSend(ws, {
          type: 'output_text',
          text: 'Backend could not connect to Azure OpenAI realtime.',
        });
        safeSend(ws, { type: 'output_text_done' });
        safeClose(ws);
      });

      realtimeWs.on('open', () => {
        // No output-token cap: the old 128-token limit cut spoken answers off
        // after a few seconds, mid-sentence.
        realtimeWs.send(
          JSON.stringify(
            buildSessionUpdate({
              codec: 'pcm16',
              voice: started.voice,
              instructions,
              tools,
              turnDetection: turnDetectionFor('browser'),
              transcriptionLanguage: transcriptionLanguageHint(started.supportedLanguages),
              transcriptionPrompt: vocabulary,
            }),
          ),
        );
        realtimeWs.send(JSON.stringify(buildResponseCreate(started.greetingInstruction)));
      });

      realtimeWs.on('message', async (payload: any) => {
        try {
          const message = JSON.parse(payload.toString());
          const kind = classifyRealtimeEvent(message.type);

          if (kind === 'assistant_text' && message.delta) {
            assistantText += message.delta;
            safeSend(ws, { type: 'output_text', text: message.delta, itemId: message.item_id });
            return;
          }

          if (kind === 'assistant_audio' && message.delta) {
            playback.onAudioDelta(message.item_id, message.delta);
            safeSend(ws, { type: 'output_audio', audio: message.delta, itemId: message.item_id });
            return;
          }

          if (kind === 'caller_speech_started') {
            // Barge-in: the service has already cancelled its reply; the
            // browser stops playback and reports how much was heard.
            toolRunner.onCallerInterrupted();
            // Lets bookings, card blocks etc. require a "yes" from a later caller turn.
            toolkit?.noteCallerTurn(clientId);
            safeSend(ws, { type: 'caller_speech_started', itemId: message.item_id });
            return;
          }

          if (kind === 'caller_transcript_delta' && message.delta) {
            safeSend(ws, { type: 'input_transcript_delta', text: String(message.delta), itemId: message.item_id });
            return;
          }

          if (kind === 'caller_transcript_failed') {
            console.warn(`Caller transcription failed [${clientId}]:`, message.error?.code || message.error?.message);
            safeSend(ws, { type: 'input_transcript_failed', itemId: message.item_id });
            return;
          }

          if (kind === 'caller_transcript') {
            const transcript = String(message.transcript || '').trim();
            if (!transcript) {
              // Noise rather than words: lets the page drop its placeholder.
              safeSend(ws, { type: 'input_transcript', text: '', itemId: message.item_id });
              return;
            }
            // Keep the browser session transcript in the conversation log so an
            // escalated web chat reaches the agent with the same context a call
            // would have.
            const switched = languageState?.observe(transcript);
            if (switched?.changed) {
              instructions = `${baseInstructions} ${replyLanguageDirective(switched.language)}`;
              safeSend(realtimeWs, buildInstructionsUpdate(instructions));
              console.log(`Reply language for ${clientId} is now ${switched.language}`);
            }
            await realtimeService.recordCallerText(clientId, transcript);
            safeSend(ws, { type: 'input_transcript', text: transcript, itemId: message.item_id });

            // Same rule-based safety net as phone calls (emergency words,
            // "talk to a person" in English / Tamil / Hindi, repeated fallbacks).
            signals.turnCount += 1;
            const trigger = escalationDetector.evaluate(transcript, signals);
            if (trigger.shouldEscalate && conversationId) {
              await raiseEscalation({
                reason: trigger.reason,
                priority: trigger.priority,
                skillGroup: trigger.skillGroup,
              }).catch((error) => console.error(`Escalation failed [${clientId}]:`, error?.message || error));
            }
            return;
          }

          if (kind === 'response_created') {
            toolRunner.onResponseCreated();
            return;
          }

          if (kind === 'function_call') {
            await toolRunner.onFunctionCall(message);
            return;
          }

          if (kind === 'response_done') {
            toolRunner.onResponseDone();
            const text = assistantText.trim();
            if (text) {
              await realtimeService.recordAssistantText(clientId, text);
              signals.fallbackStreak = escalationDetector.isFallbackReply(text, signals.fallbackMessage)
                ? signals.fallbackStreak + 1
                : 0;
            }
            safeSend(ws, { type: 'output_text_done' });
            assistantText = '';
            return;
          }

          if (kind === 'error') {
            const text = message.error?.message || 'Realtime API returned an error.';
            console.error(`Azure realtime error [${clientId}]:`, text);
            safeSend(ws, { type: 'error', text });
          }
        } catch (error) {
          console.error('Failed to handle realtime message:', error);
        }
      });

      realtimeWs.on('close', (code: number, reason: Buffer) => {
        console.warn(`Azure realtime closed [${clientId}] code ${code} ${reason?.toString() || ''}`.trim());
        safeSend(ws, { type: 'error', text: 'The voice service ended the session.' });
        safeClose(ws);
      });

    } catch (error: any) {
      console.error(`Failed to start IVR websocket session [${clientId}]:`, error?.message || error);
      safeSend(ws, {
        type: 'output_text',
        text: `Backend could not start the IVR session for this domain.`,
      });
      safeSend(ws, { type: 'output_text_done' });
      safeClose(ws);
      return;
    }

    ws.on('message', async (payload: any) => {
      try {
        const message = JSON.parse(payload.toString());

        if (message.type === 'input_audio' && message.audio) {
          // Forward immediately; nothing is written to the database per chunk.
          if (realtimeWs && realtimeWs.readyState === WebSocket.OPEN) {
            realtimeWs.send(
              JSON.stringify({
                type: 'input_audio_buffer.append',
                audio: message.audio,
              }),
            );
          }
          return;
        }

        // The browser stopped the reply after the caller interrupted; cut the
        // model's copy of that reply to what the caller actually heard.
        if (message.type === 'playback_interrupted') {
          const truncate = playback.interrupt(Number(message.playedMs) || 0, message.itemId || null);
          if (truncate) safeSend(realtimeWs, truncate);
          return;
        }

        // Caller-initiated handover from the browser client ("talk to a human").
        if (message.type === 'escalate') {
          if (!conversationId) {
            safeSend(ws, { type: 'escalation_failed', text: 'No active session to escalate.' });
            return;
          }
          await raiseEscalation({ reason: String(message.reason || 'Caller requested a human agent') });
        }
      } catch {
        safeSend(ws, { type: 'error', text: 'Invalid websocket message.' });
      }
    });

    ws.on('close', async () => {
      safeClose(realtimeWs);
      stopDevOtp();
      toolkit?.endSession(clientId);
      await realtimeService.unregisterClient(clientId);
      // A caller who leaves before any agent took the request is not waiting
      // any more; free the agent instead of leaving the claim open forever.
      if (conversationId) {
        await escalationsService
          .abandonIfUnanswered(conversationId, 'Caller left before an agent accepted.')
          .catch((error) => console.error(`Escalation cleanup failed [${clientId}]:`, error?.message || error));
      }
    });
  });

  /* ───────────────────── Agent desk (escalation console) ───────────────────── */

  agentDeskWss.on('connection', (ws: any, request: any) => {
    const subscriberId = randomUUID();
    // A domain's staff only hear about their own domain's callers and agents.
    const viewerDomain: string | null = request?.principal?.domainId ?? null;
    const sameDomain = (domainId: string | null | undefined) =>
      !viewerDomain || (Boolean(domainId) && String(domainId).toLowerCase() === viewerDomain.toLowerCase());
    const unsubscribe = escalationEvents.subscribe(subscriberId, (event) => {
      if (event.escalation && !sameDomain(event.escalation.domainId)) return;
      if (event.agent && !event.escalation && !sameDomain(event.agent.domainId)) return;
      safeSend(ws, event);
    });

    safeSend(ws, { type: 'connected', at: new Date().toISOString(), subscriberId });

    // Keep intermediaries from dropping an idle console overnight.
    const heartbeat = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      safeSend(ws, { type: 'ping', at: new Date().toISOString() });
    }, 25_000);

    const teardown = () => {
      clearInterval(heartbeat);
      unsubscribe();
    };

    ws.on('error', teardown);
    ws.on('close', teardown);
  });

  /* ───────────────────────── Twilio media stream ───────────────────────── */

  telephonyWss.on('connection', (ws: any, request: any) => {
    const clientId = randomUUID();
    const url = new URL(request.url || '/', 'http://localhost');
    void telephonyBridge.handleConnection(ws, clientId, url.searchParams).catch((error: any) => {
      console.error(`Telephony bridge failed [${clientId}]:`, error?.message || error);
      safeClose(ws);
    });
  });

  await app.listen(port, host);
  console.log(`NestJS IVR backend running on http://${host}:${port}`);
  console.log(`  browser IVR websocket   ws://${host}:${port}${WS_PATH_STUDIO}`);
  console.log(`  agent desk websocket    ws://${host}:${port}${WS_PATH_AGENT_DESK}`);
  console.log(`  telephony media stream  ws://${host}:${port}${WS_PATH_TELEPHONY}`);
}

void bootstrap();
