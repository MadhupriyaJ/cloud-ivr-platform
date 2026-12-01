/**
 * Azure OpenAI Realtime (GA protocol) helpers shared by the browser studio
 * socket (main.ts) and the Twilio phone bridge.
 *
 * Azure deprecated the preview protocol (`/openai/realtime?api-version=…`
 * with the `OpenAI-Beta: realtime=v1` header) on 2026-04-30. The GA protocol
 * differs in three ways that matter here:
 *   1. URL: `wss://<resource>/openai/v1/realtime?model=<deployment>`, with no
 *      api-version (an api-version on the GA path is rejected).
 *   2. `session.update` needs `session.type = "realtime"`, and audio settings
 *      move under `session.audio.input` / `session.audio.output`.
 *   3. Server events are renamed (`response.audio.delta` →
 *      `response.output_audio.delta`, and so on).
 *
 * `classifyRealtimeEvent` accepts both the preview and GA event names so the
 * bridges keep working whichever one the service sends.
 */

/** Audio codecs used by the two entry points. */
export type RealtimeAudioCodec =
  /** 24 kHz 16-bit PCM — browser studio. */
  | 'pcm16'
  /** 8 kHz G.711 μ-law — Twilio phone calls. */
  | 'g711_ulaw';

export type RealtimeTool = {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

/**
 * How the service decides the caller has finished speaking.
 *
 * `semantic_vad` (default) judges from the words themselves, so a caller
 * pausing in the middle of a phone number or a sentence is not cut off;
 * `server_vad` ends the turn after a fixed silence. Both stop the assistant
 * when the caller starts talking (barge-in).
 */
export type TurnDetection =
  | { type: 'semantic_vad'; eagerness: 'low' | 'medium' | 'high' | 'auto' }
  | { type: 'server_vad'; threshold: number; silenceDurationMs: number; prefixPaddingMs: number };

/** Turn detection for a channel, overridable with IVR_TURN_DETECTION / IVR_VAD_EAGERNESS. */
export function turnDetectionFor(channel: 'browser' | 'phone'): TurnDetection {
  const mode = (process.env.IVR_TURN_DETECTION || '').trim().toLowerCase();
  if (mode === 'server_vad') {
    return channel === 'phone'
      ? { type: 'server_vad', threshold: 0.55, silenceDurationMs: 600, prefixPaddingMs: 300 }
      : { type: 'server_vad', threshold: 0.6, silenceDurationMs: 600, prefixPaddingMs: 300 };
  }
  const eagerness = (process.env.IVR_VAD_EAGERNESS || '').trim().toLowerCase();
  return {
    type: 'semantic_vad',
    eagerness: ['low', 'medium', 'high', 'auto'].includes(eagerness) ? (eagerness as any) : 'auto',
  };
}

/** Input noise reduction (IVR_NOISE_REDUCTION = near_field | far_field | off). */
function noiseReduction(): Record<string, string> | null {
  const value = (process.env.IVR_NOISE_REDUCTION || 'near_field').trim().toLowerCase();
  return value === 'near_field' || value === 'far_field' ? { type: value } : null;
}

/** Lets the model hand the caller to a human agent (phone and browser). */
export const ESCALATE_TO_HUMAN_TOOL: RealtimeTool = {
  type: 'function',
  name: 'escalate_to_human',
  description:
    'Transfer the caller to a human agent. Use when the caller asks for a person, is upset, ' +
    'reports an emergency or fraud, or asks for something outside the supported intents.',
  parameters: {
    type: 'object',
    properties: {
      reason: { type: 'string', description: 'Short reason for the handover, shown to the agent.' },
      priority: {
        type: 'string',
        enum: ['low', 'normal', 'high', 'urgent'],
        description: 'urgent for medical emergencies or fraud, high when the caller is upset.',
      },
      summary: { type: 'string', description: 'One or two sentences summarising what the caller needs.' },
      emergency: {
        type: 'boolean',
        description:
          'true only for a medical emergency (chest pain, trouble breathing, unconscious, heavy bleeding, stroke signs, suicide risk). The call then goes straight to the emergency team.',
      },
    },
    required: ['reason'],
  },
};

/**
 * Default transcription model for caller speech. whisper-1 needs no separate
 * deployment; gpt-4o-transcribe / gpt-4o-mini-transcribe are more accurate
 * but must be deployed under that name and set in AZURE_OPENAI_TRANSCRIPTION_MODEL.
 */
const DEFAULT_TRANSCRIPTION_MODEL = 'whisper-1';

export function isRealtimeConfigured(): boolean {
  return Boolean(
    (process.env.AZURE_OPENAI_ENDPOINT || '').trim() &&
      (process.env.AZURE_OPENAI_DEPLOYMENT || '').trim() &&
      (process.env.AZURE_OPENAI_API_KEY || '').trim(),
  );
}

/** GA websocket URL and auth headers for the configured realtime deployment. */
export function buildAzureRealtimeConnection(): { url: string; headers: Record<string, string> } {
  const endpoint = (process.env.AZURE_OPENAI_ENDPOINT || '').trim().replace(/\/+$/, '');
  const deployment = (process.env.AZURE_OPENAI_DEPLOYMENT || '').trim();
  const apiKey = (process.env.AZURE_OPENAI_API_KEY || '').trim();

  if (!endpoint || !deployment || !apiKey) {
    throw new Error(
      'Azure OpenAI realtime configuration missing: set AZURE_OPENAI_ENDPOINT, ' +
        'AZURE_OPENAI_DEPLOYMENT and AZURE_OPENAI_API_KEY.',
    );
  }

  const host = new URL(endpoint).host;
  return {
    url: `wss://${host}/openai/v1/realtime?model=${encodeURIComponent(deployment)}`,
    // GA rejects the preview-era `OpenAI-Beta` header, so only the key is sent.
    headers: { 'api-key': apiKey },
  };
}

function audioFormat(codec: RealtimeAudioCodec): Record<string, unknown> {
  return codec === 'g711_ulaw' ? { type: 'audio/pcmu' } : { type: 'audio/pcm', rate: 24000 };
}

/** GA `session.update` event for a speech-to-speech IVR session. */
export function buildSessionUpdate(options: {
  instructions: string;
  voice?: string;
  codec: RealtimeAudioCodec;
  turnDetection: TurnDetection;
  tools?: RealtimeTool[];
  /** ISO-639-1 hint for caller transcription; omit to auto-detect. */
  transcriptionLanguage?: string;
  /** Words the caller is likely to say (doctor, department names) so they are spelled right. */
  transcriptionPrompt?: string;
}): Record<string, unknown> {
  const transcriptionModel =
    (process.env.AZURE_OPENAI_TRANSCRIPTION_MODEL || '').trim() || DEFAULT_TRANSCRIPTION_MODEL;
  const transcription: Record<string, string> = { model: transcriptionModel };
  if (options.transcriptionLanguage) {
    transcription.language = options.transcriptionLanguage;
  }
  if (options.transcriptionPrompt?.trim()) {
    transcription.prompt = options.transcriptionPrompt.trim().slice(0, 900);
  }

  const turn = options.turnDetection;
  const turnDetection: Record<string, unknown> =
    turn.type === 'semantic_vad'
      ? { type: 'semantic_vad', eagerness: turn.eagerness }
      : {
          type: 'server_vad',
          threshold: turn.threshold,
          silence_duration_ms: turn.silenceDurationMs,
          prefix_padding_ms: turn.prefixPaddingMs,
        };
  // Answer when the caller stops, and stop talking when the caller starts.
  turnDetection.create_response = true;
  turnDetection.interrupt_response = true;

  const input: Record<string, unknown> = {
    format: audioFormat(options.codec),
    transcription,
    turn_detection: turnDetection,
  };
  const reduction = noiseReduction();
  if (reduction) input.noise_reduction = reduction;

  const session: Record<string, unknown> = {
    type: 'realtime',
    instructions: options.instructions,
    output_modalities: ['audio'],
    audio: {
      input,
      output: {
        format: audioFormat(options.codec),
        voice: options.voice || 'alloy',
      },
    },
  };

  if (options.tools?.length) {
    session.tools = options.tools;
    session.tool_choice = 'auto';
  }

  return { type: 'session.update', session };
}

/** Replace only the session instructions (e.g. when the caller's reply language changes). */
export function buildInstructionsUpdate(instructions: string): Record<string, unknown> {
  return { type: 'session.update', session: { type: 'realtime', instructions } };
}

/** Ask the model to speak one response with turn-specific instructions. */
export function buildResponseCreate(instructions: string): Record<string, unknown> {
  return { type: 'response.create', response: { instructions } };
}

export type RealtimeEventKind =
  | 'response_created'
  | 'assistant_audio'
  | 'assistant_text'
  | 'caller_transcript'
  | 'caller_transcript_delta'
  | 'caller_transcript_failed'
  | 'caller_speech_started'
  | 'caller_speech_stopped'
  | 'function_call'
  | 'response_done'
  | 'error'
  | 'other';

const EVENT_KINDS: Record<string, RealtimeEventKind> = {
  // GA names
  'response.output_audio.delta': 'assistant_audio',
  'response.output_audio_transcript.delta': 'assistant_text',
  'response.output_text.delta': 'assistant_text',
  'conversation.item.audio_transcription.completed': 'caller_transcript',
  // Names shared by both protocols
  'conversation.item.input_audio_transcription.completed': 'caller_transcript',
  'conversation.item.input_audio_transcription.delta': 'caller_transcript_delta',
  'conversation.item.input_audio_transcription.failed': 'caller_transcript_failed',
  'input_audio_buffer.speech_started': 'caller_speech_started',
  'input_audio_buffer.speech_stopped': 'caller_speech_stopped',
  'response.function_call_arguments.done': 'function_call',
  'response.created': 'response_created',
  'response.done': 'response_done',
  error: 'error',
  // Preview names, still accepted
  'response.audio.delta': 'assistant_audio',
  'response.audio_transcript.delta': 'assistant_text',
  'response.text.delta': 'assistant_text',
};

/** Map a realtime server event type to what the bridges care about. */
export function classifyRealtimeEvent(type: unknown): RealtimeEventKind {
  return (typeof type === 'string' && EVENT_KINDS[type]) || 'other';
}

/**
 * Runs the model's function calls and asks it to continue afterwards.
 *
 * Each result goes back as a `function_call_output` item as soon as it is
 * ready, but the follow-up `response.create` waits until the model's current
 * response has finished AND every call from it has returned — sending it
 * while a response is still active is rejected by the service, and one
 * response can contain several calls.
 */
export class RealtimeToolRunner {
  private pending = 0;
  private responseActive = false;
  private needsFollowUp = false;
  /** Bumped when the caller interrupts; results of older calls then need no follow-up. */
  private generation = 0;

  constructor(
    private readonly send: (event: Record<string, unknown>) => void,
    private readonly execute: (name: string, args: Record<string, any>) => Promise<unknown>,
    private readonly onError: (name: string, error: unknown) => void = () => undefined,
    /** Extra fields for the follow-up `response` (e.g. instructions pinning the reply language). */
    private readonly followUp: () => Record<string, unknown> | undefined = () => undefined,
  ) {}

  onResponseCreated(): void {
    this.responseActive = true;
  }

  onResponseDone(): void {
    this.responseActive = false;
    this.maybeContinue();
  }

  /**
   * The caller started talking. Their new turn gets its own response from the
   * turn detector (and that response sees every tool result), so a follow-up
   * for calls made before the interruption would only talk over them.
   */
  onCallerInterrupted(): void {
    this.generation += 1;
    this.needsFollowUp = false;
  }

  /** Handle a `response.function_call_arguments.done` event. */
  async onFunctionCall(event: { name?: string; call_id?: string; arguments?: string }): Promise<void> {
    const name = String(event.name || '');
    let args: Record<string, any> = {};
    try {
      args = JSON.parse(event.arguments || '{}');
    } catch {
      args = {};
    }

    this.pending += 1;
    const generation = this.generation;
    let output: unknown;
    try {
      output = await this.execute(name, args);
    } catch (error) {
      this.onError(name, error);
      output = { ok: false, error: 'The tool failed; apologise and offer another option.' };
    }

    this.send({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: event.call_id, output: JSON.stringify(output ?? {}) },
    });
    this.pending -= 1;
    if (generation === this.generation) this.needsFollowUp = true;
    this.maybeContinue();
  }

  private maybeContinue(): void {
    if (this.responseActive || this.pending > 0 || !this.needsFollowUp) return;
    this.needsFollowUp = false;
    this.responseActive = true;
    const response = this.followUp();
    this.send(response ? { type: 'response.create', response } : { type: 'response.create' });
  }
}

/**
 * Barge-in bookkeeping for the assistant item currently being spoken.
 *
 * When the caller interrupts, the model must be told how much of its reply
 * the caller actually heard (`conversation.item.truncate`); otherwise it
 * believes it said the whole sentence and the conversation drifts.
 */
export class AssistantPlayback {
  private itemId: string | null = null;
  private sentMs = 0;

  /** @param bytesPerMs 48 for 24 kHz PCM16, 8 for 8 kHz G.711 μ-law. */
  constructor(private readonly bytesPerMs: number) {}

  get currentItemId(): string | null {
    return this.itemId;
  }

  /** Account one audio delta; returns true when it starts a new item. */
  onAudioDelta(itemId: string | undefined, base64Audio: string): boolean {
    const isNew = Boolean(itemId) && itemId !== this.itemId;
    if (isNew) {
      this.itemId = itemId!;
      this.sentMs = 0;
    }
    this.sentMs += Buffer.byteLength(base64Audio, 'base64') / this.bytesPerMs;
    return isNew;
  }

  /**
   * The truncate event for an interruption after `playedMs` of the item, or
   * null when the caller already heard all of it. Clears the item either way.
   */
  interrupt(playedMs: number, itemId: string | null = this.itemId): Record<string, unknown> | null {
    if (!this.itemId || itemId !== this.itemId) return null;
    const sent = Math.floor(this.sentMs);
    const heard = Math.max(0, Math.min(Math.floor(playedMs), sent));
    const event =
      heard >= sent
        ? null
        : { type: 'conversation.item.truncate', item_id: this.itemId, content_index: 0, audio_end_ms: heard };
    this.itemId = null;
    this.sentMs = 0;
    return event;
  }
}

/**
 * Instructions for the reply that follows a tool result.
 *
 * Measured: after a tool call (slot times, doctor names) the model answered
 * English callers in Tamil in up to 4 of 5 calls, whatever the session
 * instructions said. For that one response the caller's language — detected
 * from the transcript when the signal is clear — is stated outright. The
 * transcript's words are not quoted: they can be misheard, and the model
 * hears the audio itself. When the language is unclear nothing is added.
 * `response.instructions` replaces the session instructions for the
 * response, so the full instructions are repeated.
 */
export function followUpInstructions(
  sessionInstructions: string,
  callerLanguage: string | null,
): Record<string, unknown> | undefined {
  if (!callerLanguage) return undefined;
  const mix = callerLanguage === 'English' ? '' : ', keeping any English words the caller uses';
  return {
    instructions:
      `${sessionInstructions} For this reply: the caller is speaking ${callerLanguage}. ` +
      `Reply only in ${callerLanguage}${mix}. Doctor names and tool results never change the language.`,
  };
}
