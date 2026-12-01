/**
 * Minimal TwiML builders.
 *
 * The Twilio helper SDK is deliberately not a dependency: the platform only
 * needs four verbs and an HMAC check, and keeping the surface small avoids
 * pulling a large SDK into the container image.
 */

import type { SayLine } from './prompts';

/** Escape text destined for an XML text node or attribute value. */
export function escapeXml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** `<Say>` per line, each in its own language and voice. */
export function sayLinesXml(lines: SayLine[], indent = '  '): string {
  return lines
    .map((line) => `${indent}<Say language="${escapeXml(line.language)}" voice="${escapeXml(line.voice)}">${escapeXml(line.text)}</Say>`)
    .join('\n');
}

function document(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n${body}\n</Response>`;
}

/**
 * Answer the call and open a bidirectional media stream to our websocket.
 * `<Connect>` blocks until the stream ends, which is what keeps the caller on
 * the line while the realtime model talks to them.
 */
export function connectStreamTwiml(input: {
  streamUrl: string;
  greeting?: string;
  parameters?: Record<string, string>;
  /**
   * Fetched by Twilio when the stream ends while the caller is still on the
   * line, i.e. the backend closed it because the AI failed or an emergency
   * was detected. A caller hang-up or a REST redirect never reaches it.
   */
  fallbackUrl?: string;
}): string {
  const parameters = Object.entries(input.parameters ?? {})
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([name, value]) => `      <Parameter name="${escapeXml(name)}" value="${escapeXml(value)}" />`)
    .join('\n');

  const greeting = input.greeting
    ? `  <Say voice="alice">${escapeXml(input.greeting)}</Say>\n`
    : '';

  const fallback = input.fallbackUrl ? `\n  <Redirect method="POST">${escapeXml(input.fallbackUrl)}</Redirect>` : '';

  return document(
    `${greeting}  <Connect>\n    <Stream url="${escapeXml(input.streamUrl)}">\n${parameters}\n    </Stream>\n  </Connect>${fallback}`,
  );
}

/** Warm transfer to a human. `callerId` must be a number owned at the provider. */
export function dialTwiml(input: {
  target: string;
  callerId?: string;
  announcement?: string;
  /** Multi-language announcement; used instead of `announcement` when given. */
  announcementLines?: SayLine[];
  timeoutSeconds?: number;
  actionUrl?: string;
}): string {
  const announcement = input.announcementLines?.length
    ? `${sayLinesXml(input.announcementLines)}\n`
    : input.announcement
      ? `  <Say voice="alice">${escapeXml(input.announcement)}</Say>\n`
      : '';
  const attributes = [
    `timeout="${input.timeoutSeconds ?? 30}"`,
    input.callerId ? `callerId="${escapeXml(input.callerId)}"` : '',
    input.actionUrl ? `action="${escapeXml(input.actionUrl)}" method="POST"` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const isSip = input.target.trim().toLowerCase().startsWith('sip:');
  const destination = isSip
    ? `    <Sip>${escapeXml(input.target)}</Sip>`
    : `    <Number>${escapeXml(input.target)}</Number>`;

  return document(`${announcement}  <Dial ${attributes}>\n${destination}\n  </Dial>`);
}

/** Park the caller in a hold queue when no human is reachable yet. */
export function holdTwiml(input: { message: string; waitUrl?: string; redirectUrl?: string }): string {
  const parts = [`  <Say voice="alice">${escapeXml(input.message)}</Say>`];
  if (input.waitUrl) {
    parts.push(`  <Play loop="0">${escapeXml(input.waitUrl)}</Play>`);
  } else {
    parts.push('  <Pause length="15" />');
  }
  if (input.redirectUrl) {
    parts.push(`  <Redirect method="POST">${escapeXml(input.redirectUrl)}</Redirect>`);
  }
  return document(parts.join('\n'));
}

export function sayHangupTwiml(message: string): string {
  return document(`  <Say voice="alice">${escapeXml(message)}</Say>\n  <Hangup />`);
}

/** Speak the lines (repeated `repeat` times) and hang up. */
export function sayLinesHangupTwiml(lines: SayLine[], repeat = 1): string {
  const body = Array.from({ length: Math.max(1, repeat) }, () => sayLinesXml(lines)).join('\n');
  return document(`${body}\n  <Hangup />`);
}

/** Speak the lines, then continue at `url` (a fresh TwiML request). */
export function sayLinesRedirectTwiml(lines: SayLine[], url: string): string {
  return document(`${sayLinesXml(lines)}\n  <Redirect method="POST">${escapeXml(url)}</Redirect>`);
}

/**
 * Keypad / speech menu. Twilio posts `Digits` or `SpeechResult` to
 * `actionUrl`; with no input it falls through to `timeoutUrl`.
 */
export function gatherTwiml(input: {
  lines: SayLine[];
  actionUrl: string;
  timeoutUrl: string;
  timeoutSeconds?: number;
  numDigits?: number;
  speech?: { language: string; hints?: string };
}): string {
  const attributes = [
    `input="${input.speech ? 'dtmf speech' : 'dtmf'}"`,
    `numDigits="${input.numDigits ?? 1}"`,
    `timeout="${input.timeoutSeconds ?? 6}"`,
    `action="${escapeXml(input.actionUrl)}"`,
    'method="POST"',
    'actionOnEmptyResult="false"',
    input.speech ? `language="${escapeXml(input.speech.language)}" speechTimeout="auto"` : '',
    input.speech?.hints ? `hints="${escapeXml(input.speech.hints)}"` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return document(
    `  <Gather ${attributes}>\n${sayLinesXml(input.lines, '    ')}\n  </Gather>\n  <Redirect method="POST">${escapeXml(input.timeoutUrl)}</Redirect>`,
  );
}

export function rejectTwiml(reason: 'busy' | 'rejected' = 'rejected'): string {
  return document(`  <Reject reason="${reason}" />`);
}
