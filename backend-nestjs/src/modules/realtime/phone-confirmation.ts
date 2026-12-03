import { normalizeMobile, readBackDigits } from '../../common/phone';
import type { ToolResult } from './domain-toolkit';

/**
 * A mobile number the caller SAID is used only after it was read back to
 * them and they said yes, enforced here rather than left to the model: one
 * misheard digit would book on, text, or look up a stranger's number (a valid
 * 10-digit number passes every format check).
 *
 * Flow: the tool is called with the heard number → `needs_number_confirmation`
 * with the digits to read back → the caller says yes → the same number again
 * in a LATER caller turn goes through. A corrected number starts over.
 *
 * Not asked again for: the number the caller is calling from (caller ID,
 * nothing to mishear), or a number already confirmed in this call. Without
 * caller-turn tracking (callerTurns undefined: tests, old bridges) the check
 * is off, like the booking read-back gate.
 */

export type PhoneConfirmationState = {
  callerPhone?: string;
  callerTurns?: number;
  confirmedPhones?: Set<string>;
  pendingPhone?: { e164: string; turn: number };
};

/** null = go ahead with `e164`; otherwise return this result to the model. */
export function confirmSpokenNumber(session: PhoneConfirmationState, e164: string, spoken: boolean): ToolResult | null {
  if (!spoken || session.callerTurns === undefined) return null;
  session.confirmedPhones ??= new Set();
  if (session.confirmedPhones.has(e164)) return null;

  const callerId = session.callerPhone ? normalizeMobile(session.callerPhone) : null;
  const pending = session.pendingPhone;
  if ((callerId?.ok && callerId.e164 === e164) || (pending && pending.e164 === e164 && session.callerTurns > pending.turn)) {
    session.confirmedPhones.add(e164);
    session.pendingPhone = undefined;
    return null;
  }

  session.pendingPhone = { e164, turn: session.callerTurns };
  return {
    ok: false,
    needs_number_confirmation: true,
    read_back: { mobile: readBackDigits(e164) },
    message:
      'Not checked yet. Read read_back.mobile to the caller digit by digit, in their language, and ask if it is correct. Stop and wait. ' +
      'If they say yes, call the same tool again with the same number in their next turn. If they correct a digit, call it with the corrected number.',
  };
}
