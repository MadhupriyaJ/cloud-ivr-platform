import { signValue, verifySignedValue } from '../auth/auth-crypto';

/**
 * The Twilio media websocket has no Twilio signature we can check, and its
 * custom parameters (caller number, domain) would otherwise be trusted from
 * anyone who connects. The signature-checked incoming-call webhook therefore
 * puts an HMAC of the CallSid into the TwiML; the websocket accepts a stream
 * only when that token matches the stream's CallSid.
 */
const PURPOSE = 'twilio-media-stream';
const TTL_SECONDS = 300;

export function issueStreamToken(callSid: string): string {
  return signValue(PURPOSE, callSid, TTL_SECONDS);
}

export function verifyStreamToken(callSid: string, token: string | undefined): boolean {
  return Boolean(callSid) && verifySignedValue(PURPOSE, callSid, token);
}
