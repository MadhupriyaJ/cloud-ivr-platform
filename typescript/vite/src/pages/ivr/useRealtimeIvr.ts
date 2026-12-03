import { useCallback, useMemo, useRef, useState } from 'react';
import { websocketTicket, withTicket } from '@/auth/session';
import { fromBase64, floatToPcm16, rmsLevel, toBase64 } from './audio';
import type { ClientMessage, IvrStatus, ServerMessage, TranscriptEntry } from './types';

/*
 * Browser side of the realtime voice IVR (same AI, tools and language rules
 * as a phone call). Microphone audio streams to the backend /ws socket; the
 * assistant's audio streams back and is played here.
 *
 * Barge-in: when the backend reports that the caller started speaking, the
 * assistant's audio is stopped at once and the backend is told how much of
 * the reply was actually heard, so the model knows where it was cut off.
 *
 * While the assistant is talking, microphone audio is forwarded only when it
 * is clearly the caller (louder than what is left of the speaker echo after
 * the browser's echo cancellation). Headphones make this foolproof.
 */

const SAMPLE_RATE = 24000;
/** ~43 ms of audio per microphone frame at 24 kHz. */
const FRAME_SIZE = 1024;
/** Mic level (RMS) that counts as the caller talking over the assistant. */
const BARGE_IN_RMS = 0.025;
/** Consecutive loud frames (~85 ms) before mic audio is let through during playback. */
const BARGE_IN_FRAMES = 2;
/** Frames kept from just before the gate opened, so the first word is not lost (~340 ms). */
const PREROLL_FRAMES = 8;
/** Quiet frames (~0.5 s) after which the gate closes again if it was only echo. */
const GATE_HOLD_FRAMES = 12;
const MAX_ENTRIES = 400;

const TOOL_LABELS: Record<string, string> = {
  find_doctors: 'Looking up doctors',
  get_available_slots: 'Checking free slots',
  verify_patient: 'Verifying the patient',
  register_patient: 'Registering a new patient',
  book_appointment: 'Booking the appointment',
  list_my_appointments: 'Reading the patient’s appointments',
  send_appointment_sms: 'Texting the appointment details',
  cancel_appointment: 'Cancelling the appointment',
  reschedule_appointment: 'Rescheduling the appointment',
  get_lab_reports: 'Checking lab reports',
  get_bills: 'Checking bills',
  escalate_to_human: 'Requesting a staff member'
};

export type ToolResultEvent = { id: number; name: string; result: Record<string, any> };

function resolveWsUrl(domainId: string): string {
  const fromEnv = import.meta.env.VITE_BACKEND_WS_URL as string | undefined;
  const encodedDomain = encodeURIComponent(domainId.trim().toLowerCase());
  if (fromEnv && fromEnv.trim()) {
    const cleaned = fromEnv.trim();
    const joiner = cleaned.includes('?') ? '&' : '?';
    return `${cleaned}${joiner}domain=${encodedDomain}`;
  }
  // Same origin, so it works through the Vite proxy or any reverse proxy.
  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${protocol}://${window.location.host}/ws?domain=${encodedDomain}`;
}

type ScheduledChunk = { source: AudioBufferSourceNode; start: number; duration: number };

export function useRealtimeIvr() {
  const [status, setStatus] = useState<IvrStatus>('idle');
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [toolResults, setToolResults] = useState<ToolResultEvent[]>([]);
  const [assistantSpeaking, setAssistantSpeaking] = useState(false);
  /** Test mode only (no SMS/WhatsApp provider): the verification code the caller would have received. */
  const [testCode, setTestCode] = useState<{ mobile: string; code: string } | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const processorNodeRef = useRef<ScriptProcessorNode | null>(null);

  // Playback of the assistant's current reply.
  const playCursorRef = useRef(0);
  const playItemIdRef = useRef<string | null>(null);
  const itemChunksRef = useRef<ScheduledChunk[]>([]);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const interruptedItemsRef = useRef<Set<string>>(new Set());

  // Barge-in gate while the assistant is talking.
  const gateOpenRef = useRef(false);
  const loudFramesRef = useRef(0);
  const quietFramesRef = useRef(0);
  const prerollRef = useRef<Float32Array[]>([]);
  const toolResultIdRef = useRef(0);

  /* ───────────────────────── transcript entries ───────────────────────── */

  const upsertEntry = useCallback(
    (id: string, role: TranscriptEntry['role'], update: (entry: TranscriptEntry) => TranscriptEntry) => {
      setEntries((prev) => {
        const index = prev.findIndex((entry) => entry.id === id);
        if (index >= 0) {
          const next = [...prev];
          next[index] = update(prev[index]);
          return next;
        }
        return [...prev, update({ id, role, text: '', state: 'live' })].slice(-MAX_ENTRIES);
      });
    },
    []
  );

  const removeEntry = useCallback((id: string) => {
    setEntries((prev) => prev.filter((entry) => entry.id !== id));
  }, []);

  const addEvent = useCallback((text: string) => {
    setEntries((prev) =>
      [...prev, { id: `e:${Date.now()}:${Math.random()}`, role: 'event' as const, text, state: 'final' as const }].slice(
        -MAX_ENTRIES
      )
    );
  }, []);

  /* ───────────────────────── assistant playback ───────────────────────── */

  const playPcm16 = useCallback((base64Audio: string, itemId?: string) => {
    const context = audioCtxRef.current;
    if (!context) return;
    // Audio still in flight for a reply the caller already interrupted.
    if (itemId && interruptedItemsRef.current.has(itemId)) return;

    if (itemId && itemId !== playItemIdRef.current) {
      playItemIdRef.current = itemId;
      itemChunksRef.current = [];
    }

    const bytes = fromBase64(base64Audio);
    const sampleCount = Math.floor(bytes.byteLength / 2);
    if (!sampleCount) return;
    const buffer = context.createBuffer(1, sampleCount, context.sampleRate);
    const channel = buffer.getChannelData(0);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let index = 0; index < sampleCount; index += 1) {
      channel[index] = view.getInt16(index * 2, true) / 0x8000;
    }

    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    if (playCursorRef.current < context.currentTime) {
      playCursorRef.current = context.currentTime;
    }
    const start = playCursorRef.current;
    source.start(start);
    playCursorRef.current += buffer.duration;

    activeSourcesRef.current.add(source);
    itemChunksRef.current.push({ source, start, duration: buffer.duration });
    setAssistantSpeaking(true);
    source.onended = () => {
      activeSourcesRef.current.delete(source);
      if (activeSourcesRef.current.size === 0) setAssistantSpeaking(false);
    };
  }, []);

  /** Stop the reply now; returns what was heard of it, or null if nothing was playing. */
  const stopPlayback = useCallback((): { itemId: string; playedMs: number } | null => {
    const context = audioCtxRef.current;
    const itemId = playItemIdRef.current;
    const wasPlaying = Boolean(context && playCursorRef.current > context.currentTime + 0.02);

    let playedMs = 0;
    if (context) {
      const now = context.currentTime;
      for (const chunk of itemChunksRef.current) {
        playedMs += Math.max(0, Math.min(now - chunk.start, chunk.duration)) * 1000;
      }
      playCursorRef.current = now;
    }
    activeSourcesRef.current.forEach((source) => {
      try {
        source.stop();
      } catch {
        // already stopped
      }
    });
    activeSourcesRef.current.clear();
    itemChunksRef.current = [];
    playItemIdRef.current = null;
    setAssistantSpeaking(false);

    if (!wasPlaying || !itemId) return null;
    interruptedItemsRef.current.add(itemId);
    return { itemId, playedMs: Math.round(playedMs) };
  }, []);

  /* ───────────────────────── microphone ───────────────────────── */

  const sendFrame = useCallback((frame: Float32Array) => {
    const socket = wsRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const payload: ClientMessage = { type: 'input_audio', audio: toBase64(floatToPcm16(frame)) };
    socket.send(JSON.stringify(payload));
  }, []);

  const handleMicFrame = useCallback(
    (input: Float32Array) => {
      const context = audioCtxRef.current;
      if (!context) return;
      const assistantPlaying = playCursorRef.current > context.currentTime + 0.05;

      if (!assistantPlaying) {
        gateOpenRef.current = false;
        loudFramesRef.current = 0;
        prerollRef.current = [];
        sendFrame(input);
        return;
      }

      const loud = rmsLevel(input) >= BARGE_IN_RMS;
      if (gateOpenRef.current) {
        sendFrame(input);
        quietFramesRef.current = loud ? 0 : quietFramesRef.current + 1;
        if (quietFramesRef.current >= GATE_HOLD_FRAMES) gateOpenRef.current = false;
        return;
      }

      // The frame buffer is reused by the browser, so keep a copy.
      prerollRef.current.push(new Float32Array(input));
      if (prerollRef.current.length > PREROLL_FRAMES) prerollRef.current.shift();
      loudFramesRef.current = loud ? loudFramesRef.current + 1 : 0;

      if (loudFramesRef.current >= BARGE_IN_FRAMES) {
        // The caller is talking over the assistant: let it through, starting
        // a little before the moment it was detected.
        gateOpenRef.current = true;
        quietFramesRef.current = 0;
        prerollRef.current.forEach(sendFrame);
        prerollRef.current = [];
        return;
      }
      // Keep the line "open" with silence instead of the speaker echo.
      sendFrame(new Float32Array(input.length));
    },
    [sendFrame]
  );

  /* ───────────────────────── session ───────────────────────── */

  const teardownAudio = useCallback(() => {
    stopPlayback();
    processorNodeRef.current?.disconnect();
    sourceNodeRef.current?.disconnect();
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    void audioCtxRef.current?.close().catch(() => undefined);
    processorNodeRef.current = null;
    sourceNodeRef.current = null;
    mediaStreamRef.current = null;
    audioCtxRef.current = null;
    playCursorRef.current = 0;
    interruptedItemsRef.current.clear();
    gateOpenRef.current = false;
    prerollRef.current = [];
  }, [stopPlayback]);

  const handleServerMessage = useCallback(
    (message: ServerMessage) => {
      switch (message.type) {
        case 'output_audio':
          playPcm16(message.audio, message.itemId);
          return;

        case 'output_text': {
          const id = `a:${message.itemId || 'current'}`;
          upsertEntry(id, 'assistant', (entry) => ({ ...entry, text: entry.text + message.text }));
          return;
        }

        case 'output_text_done':
          setEntries((prev) =>
            prev.map((entry) =>
              entry.role === 'assistant' && entry.state === 'live' ? { ...entry, state: 'final' } : entry
            )
          );
          return;

        case 'caller_speech_started': {
          const cut = stopPlayback();
          if (cut) {
            const socket = wsRef.current;
            if (socket && socket.readyState === WebSocket.OPEN) {
              const payload: ClientMessage = { type: 'playback_interrupted', ...cut };
              socket.send(JSON.stringify(payload));
            }
            upsertEntry(`a:${cut.itemId}`, 'assistant', (entry) => ({ ...entry, state: 'interrupted' }));
          }
          // Placeholder so the caller's words appear before the reply to them.
          upsertEntry(`c:${message.itemId || Date.now()}`, 'caller', (entry) => entry);
          return;
        }

        case 'input_transcript_delta':
          upsertEntry(`c:${message.itemId || 'current'}`, 'caller', (entry) => ({
            ...entry,
            text: entry.text + message.text
          }));
          return;

        case 'input_transcript': {
          const id = `c:${message.itemId || Date.now()}`;
          if (!message.text.trim()) {
            removeEntry(id); // noise, not words
            return;
          }
          upsertEntry(id, 'caller', (entry) => ({ ...entry, text: message.text.trim(), state: 'final' }));
          return;
        }

        case 'input_transcript_failed':
          upsertEntry(`c:${message.itemId || Date.now()}`, 'caller', (entry) => ({
            ...entry,
            text: entry.text || '(speech not transcribed — the assistant still heard it)',
            state: 'final'
          }));
          return;

        case 'tool_call':
          addEvent(`${TOOL_LABELS[message.name] || message.name}…`);
          return;

        case 'tool_result':
          toolResultIdRef.current += 1;
          setToolResults((prev) =>
            [...prev, { id: toolResultIdRef.current, name: message.name, result: message.result }].slice(-20)
          );
          return;

        case 'dev_otp':
          setTestCode({ mobile: message.mobile, code: message.code });
          addEvent(`Test mode: verification code for ${message.mobile} is shown above (no SMS/WhatsApp provider).`);
          return;

        case 'escalated':
          addEvent(
            `Staff member requested (${message.status}). Reference ${message.escalationId.slice(0, 8)} — see the Escalation Console.`
          );
          return;

        case 'escalation_failed':
          addEvent(`Could not request a staff member: ${message.text}`);
          return;

        case 'error':
          addEvent(`Error: ${message.text}`);
          return;

        default:
          return;
      }
    },
    [addEvent, playPcm16, removeEntry, stopPlayback, upsertEntry]
  );

  const start = useCallback(
    async (domainId: string) => {
      if (status !== 'idle') return;
      if (!domainId.trim()) {
        addEvent('Select a domain before starting.');
        return;
      }

      setStatus('connecting');
      setToolResults([]);
      setTestCode(null);
      let mediaStream: MediaStream;
      try {
        // Ask for the microphone first, so a denied permission does not open a session.
        mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });
      } catch (error) {
        addEvent(`Microphone not available: ${String(error)}`);
        setStatus('idle');
        return;
      }
      mediaStreamRef.current = mediaStream;

      let ticket: string;
      try {
        ticket = await websocketTicket('ivr_test');
      } catch (error) {
        addEvent(`Not allowed to start a test call: ${String(error)}`);
        mediaStream.getTracks().forEach((track) => track.stop());
        mediaStreamRef.current = null;
        setStatus('idle');
        return;
      }
      const socket = new WebSocket(withTicket(resolveWsUrl(domainId), ticket));
      wsRef.current = socket;

      socket.onopen = () => {
        try {
          const audioContext = new AudioContext({ sampleRate: SAMPLE_RATE });
          audioCtxRef.current = audioContext;
          playCursorRef.current = audioContext.currentTime;

          const sourceNode = audioContext.createMediaStreamSource(mediaStream);
          sourceNodeRef.current = sourceNode;
          const processorNode = audioContext.createScriptProcessor(FRAME_SIZE, 1, 1);
          processorNodeRef.current = processorNode;
          processorNode.onaudioprocess = (event) => handleMicFrame(event.inputBuffer.getChannelData(0));
          sourceNode.connect(processorNode);
          processorNode.connect(audioContext.destination);

          setStatus('connected');
          addEvent('Call connected. Speak any time — you can interrupt the assistant.');
        } catch (error) {
          addEvent(`Audio init failed: ${String(error)}`);
          socket.close();
        }
      };

      socket.onmessage = (event) => {
        try {
          handleServerMessage(JSON.parse(event.data) as ServerMessage);
        } catch {
          // ignore malformed frames
        }
      };

      socket.onerror = () => addEvent('Connection error.');

      socket.onclose = () => {
        if (wsRef.current === socket) {
          wsRef.current = null;
          teardownAudio();
          setStatus('idle');
          addEvent('Call ended.');
        }
      };
    },
    [addEvent, handleMicFrame, handleServerMessage, status, teardownAudio]
  );

  const stop = useCallback(() => {
    const socket = wsRef.current;
    wsRef.current = null;
    if (socket) {
      socket.close();
      addEvent('Call ended.');
    }
    teardownAudio();
    setStatus('idle');
  }, [addEvent, teardownAudio]);

  const clearLogs = useCallback(() => {
    setEntries([]);
    setToolResults([]);
    setTestCode(null);
  }, []);

  /** Ask for a human agent for this session ("Talk to a human" button). */
  const escalate = useCallback(
    (reason?: string) => {
      const socket = wsRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        addEvent('Start a call before requesting a staff member.');
        return;
      }
      const payload: ClientMessage = { type: 'escalate', reason: reason || 'Caller requested a human agent' };
      socket.send(JSON.stringify(payload));
    },
    [addEvent]
  );

  /** Plain text lines, for simple log views. */
  const logs = useMemo(
    () =>
      entries.map((entry) =>
        entry.role === 'caller' ? `You: ${entry.text}` : entry.role === 'assistant' ? `AI: ${entry.text}` : entry.text
      ),
    [entries]
  );

  return {
    status,
    entries,
    logs,
    toolResults,
    assistantSpeaking,
    testCode,
    start,
    stop,
    escalate,
    clearLogs
  };
}
