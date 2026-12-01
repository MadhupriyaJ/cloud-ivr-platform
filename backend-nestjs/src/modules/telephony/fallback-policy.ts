import { dialTwiml, sayLinesHangupTwiml } from './twiml';
import { PromptKey, promptLines } from './prompts';

/**
 * What Twilio does when the AI cannot (or must not) keep a call.
 *
 * emergency: emergency destination(s) first, then the human backups, and if
 *   nobody answers, spoken advice to call the local emergency number — the
 *   caller is never left in silence or cut off without a word.
 * backup: the line's human number(s); if none answer, an apology and a
 *   callback note.
 *
 * Each `<Dial>` posts its result to `resultUrl(next attempt)`, which calls
 * this again with the next number in the chain.
 */
export type FallbackKind = 'emergency' | 'backup';

export const DIAL_TIMEOUT_SECONDS = { emergency: 25, backup: 30 } as const;

export function fallbackTwiml(input: {
  kind: FallbackKind;
  attempt: number;
  chain: string[];
  callerId?: string;
  /** Replaces the first backup announcement (e.g. the caller asked for a person, the AI did not fail). */
  openingPrompt?: PromptKey;
  resultUrl: (nextAttempt: number) => string;
}): string {
  const target = input.chain[input.attempt];
  if (!target) {
    return input.kind === 'emergency'
      ? sayLinesHangupTwiml(promptLines('emergencyAdvice'), 2)
      : sayLinesHangupTwiml(promptLines('agentsUnavailable'));
  }
  const announcementLines =
    input.kind === 'emergency'
      ? promptLines(input.attempt === 0 ? 'emergencyConnecting' : 'emergencyRetry')
      : input.attempt === 0
        ? promptLines(input.openingPrompt ?? 'aiUnavailable')
        : promptLines('connectingAgent');
  return dialTwiml({
    target,
    callerId: input.callerId,
    announcementLines,
    timeoutSeconds: DIAL_TIMEOUT_SECONDS[input.kind],
    actionUrl: input.resultUrl(input.attempt + 1),
  });
}

/** Dial outcomes that mean a person picked up. */
export function dialAnswered(status: unknown): boolean {
  return status === 'completed' || status === 'answered';
}

/** Ordered, de-duplicated list of dialable targets. */
export function buildChain(candidates: Array<string | null | undefined>, normalize: (value: string) => string): string[] {
  const seen = new Set<string>();
  const chain: string[] = [];
  for (const candidate of candidates) {
    const value = candidate ? normalize(candidate) : '';
    if (value && !seen.has(value)) {
      seen.add(value);
      chain.push(value);
    }
  }
  return chain;
}

/**
 * Why the AI side failed, from the Azure websocket handshake. Auth and
 * configuration problems are not worth retrying; network and server errors
 * get one retry before the caller is moved to a human.
 */
export type AiFailure = 'ai_auth_failed' | 'ai_not_configured' | 'ai_unavailable' | 'ai_connect_timeout' | 'ai_disconnected' | 'session_start_failed';

export function classifyHandshakeFailure(statusCode?: number, message?: string): { reason: AiFailure; retry: boolean } {
  if (statusCode === 401 || statusCode === 403) return { reason: 'ai_auth_failed', retry: false };
  if (statusCode === 404 || statusCode === 400) return { reason: 'ai_not_configured', retry: false };
  if (/configuration missing/i.test(message || '')) return { reason: 'ai_not_configured', retry: false };
  return { reason: 'ai_unavailable', retry: true };
}
