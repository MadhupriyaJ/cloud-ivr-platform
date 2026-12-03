import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHmac, randomInt, timingSafeEqual } from 'crypto';
import { SmsService } from '../notifications/sms.service';
import { RateLimiterService } from '../../common/rate-limiter';
import { isProduction } from '../auth/auth-crypto';
import { maskPhone } from '../../common/masking';
import { normalizeMobile } from '../../common/phone';
import type { ToolResult } from '../realtime/domain-toolkit';

/**
 * One-time code to the caller's mobile, before anything is booked, cancelled
 * or read out (hospital) and before any bank query. The read-back
 * (phone-confirmation.ts) makes sure the number was heard right; the code
 * proves the caller actually has that phone.
 *
 * Delivery (PHONE_OTP=required, the default):
 *   - 'send': SMS or WhatsApp, whichever MESSAGING_CHANNEL is configured;
 *   - 'dev':  no provider and not production: the code is NOT sent, it is
 *             logged and shown on the IVR Test page, so the flow can be tested
 *             without paying for messages (PHONE_OTP_DEV_MODE=false turns it off);
 *   - 'unavailable': production without a provider: nothing can be verified,
 *             the assistant offers a staff member (fail closed).
 * PHONE_OTP=off switches the codes off (read-back only).
 *
 * Codes: 6 digits, 5 minutes, 3 tries, at most 3 per number per hour and one
 * per 30 seconds (a caller cannot flood someone's phone). Only an HMAC of the
 * code is kept, in the call's own session.
 */

export type OtpMode = 'off' | 'send' | 'dev' | 'unavailable';

/** What a toolkit keeps per call. */
export type OtpSessionState = {
  callerPhone?: string;
  conversationId?: string;
  phoneOtp?: { e164: string; hash: string; expiresAt: number; attempts: number };
  otpVerifiedPhones?: Set<string>;
};

const TTL_MS = 5 * 60_000;
const MAX_ATTEMPTS = 3;
const PER_HOUR = 3;

@Injectable()
export class PhoneOtpService {
  private readonly logger = new Logger(PhoneOtpService.name);
  private readonly secret = `${process.env.AUTH_JWT_SECRET || 'phone-otp'}:phone-otp`;
  private readonly devListeners = new Set<(event: { conversationId?: string; mobile: string; code: string }) => void>();
  private readonly localHits = new Map<string, number[]>();

  constructor(
    private readonly sms: SmsService,
    @Optional() private readonly rateLimiter?: RateLimiterService,
  ) {}

  get mode(): OtpMode {
    if ((process.env.PHONE_OTP || 'required').trim().toLowerCase() === 'off') return 'off';
    if (this.sms.isConfigured) return 'send';
    const devAllowed = (process.env.PHONE_OTP_DEV_MODE || 'true').trim().toLowerCase() !== 'false';
    return !isProduction() && devAllowed ? 'dev' : 'unavailable';
  }

  /** The IVR Test page shows test-mode codes (main.ts forwards them to the browser of that call). */
  onDevCode(listener: (event: { conversationId?: string; mobile: string; code: string }) => void): () => void {
    this.devListeners.add(listener);
    return () => this.devListeners.delete(listener);
  }

  /**
   * null = this number is proven for this call, go ahead. Otherwise the result
   * to give the model: a code was sent, the code was wrong, or codes are off.
   */
  async require(state: OtpSessionState, e164: string, input: { code?: string; resend?: boolean } = {}): Promise<ToolResult | null> {
    const mode = this.mode;
    if (mode === 'off') return null;
    state.otpVerifiedPhones ??= new Set();
    if (state.otpVerifiedPhones.has(e164)) return null;
    if (this.trustsCallerId(state, e164)) {
      state.otpVerifiedPhones.add(e164);
      return null;
    }
    if (mode === 'unavailable') {
      return { ok: false, otp_unavailable: true, error: 'Verification codes cannot be sent on this line right now, so nothing can be booked or looked up. Apologise and offer a staff member.' };
    }

    const code = String(input.code || '').replace(/\D/g, '');
    const challenge = state.phoneOtp && state.phoneOtp.e164 === e164 ? state.phoneOtp : undefined;
    if (code) {
      if (!challenge || challenge.expiresAt <= Date.now()) {
        state.phoneOtp = undefined;
        return { ok: false, otp_expired: true, error: 'That code has expired or was not sent to this number. Call again with resend_otp true to send a new one.' };
      }
      if (code.length === 6 && this.matches(challenge.hash, e164, code)) {
        state.phoneOtp = undefined;
        state.otpVerifiedPhones.add(e164);
        return null;
      }
      challenge.attempts += 1;
      const left = MAX_ATTEMPTS - challenge.attempts;
      if (left <= 0) {
        state.phoneOtp = undefined;
        return { ok: false, otp_wrong: true, attempts_left: 0, error: 'Too many wrong codes. Offer to send a new code (resend_otp true) or a staff member.' };
      }
      return { ok: false, otp_wrong: true, attempts_left: left, error: `That code is not correct (${left} tries left). Ask the caller to read the 6-digit code again.` };
    }

    if (challenge && challenge.expiresAt > Date.now() && !input.resend) {
      return { ok: false, needs_otp: true, otp_sent: true, message: 'A code was already sent to this number. Ask the caller to read it out and call again with otp_code. If they did not get it, call again with resend_otp true.' };
    }
    return this.send(state, e164);
  }

  private async send(state: OtpSessionState, e164: string): Promise<ToolResult> {
    if (!(await this.allowed(e164))) {
      return { ok: false, otp_rate_limited: true, error: 'Too many codes were sent to this number. Ask the caller to try again later, or offer a staff member.' };
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const last4 = e164.slice(-4);
    if (this.mode === 'dev') {
      // Test mode: nothing leaves the server. Never in production (see mode).
      this.logger.warn(`[TEST MODE] Verification code for ${maskPhone(e164)}: ${code} (no SMS/WhatsApp provider configured)`);
      for (const listener of this.devListeners) listener({ conversationId: state.conversationId, mobile: maskPhone(e164), code });
    } else {
      const sent = await this.sms.send(e164, `${code} is your verification code. It is valid for 5 minutes. Do not share it with anyone.`, {
        templateKey: 'phone_otp',
        vars: { code },
      });
      if (sent.status !== 'sent') {
        return { ok: false, otp_failed: true, error: 'The verification code could not be sent. Ask the caller to check the number, or offer a staff member.' };
      }
    }
    state.phoneOtp = { e164, hash: this.hash(e164, code), expiresAt: Date.now() + TTL_MS, attempts: 0 };
    const channel = this.mode === 'dev' ? 'test mode (shown on the IVR Test page)' : this.sms.channelLabel;
    return {
      ok: false,
      needs_otp: true,
      otp_sent: true,
      mobile_last_digits: last4,
      message: `A 6-digit code was sent by ${channel} to the number ending ${last4}. Ask the caller to read it out, then call the same tool again with the same number and otp_code. Never say the code yourself.`,
    };
  }

  /** PHONE_OTP_TRUST_CALLER_ID=true: a call FROM the number proves it (off by default: every number gets a code). */
  private trustsCallerId(state: OtpSessionState, e164: string): boolean {
    if ((process.env.PHONE_OTP_TRUST_CALLER_ID || '').trim().toLowerCase() !== 'true' || !state.callerPhone) return false;
    const callerId = normalizeMobile(state.callerPhone);
    return callerId.ok && callerId.e164 === e164;
  }

  private async allowed(e164: string): Promise<boolean> {
    if (this.rateLimiter) {
      const cooldown = await this.rateLimiter.hit(`phone-otp-cooldown:${e164}`, 1, 30_000);
      const hourly = await this.rateLimiter.hit(`phone-otp:${e164}`, PER_HOUR, 3_600_000);
      return cooldown.allowed && hourly.allowed;
    }
    const now = Date.now();
    const hits = (this.localHits.get(e164) ?? []).filter((at) => at > now - 3_600_000);
    if (hits.length >= PER_HOUR || (hits.length && now - hits[hits.length - 1] < 30_000)) return false;
    this.localHits.set(e164, [...hits, now]);
    return true;
  }

  private hash(e164: string, code: string): string {
    return createHmac('sha256', this.secret).update(`${e164}:${code}`).digest('hex');
  }

  private matches(expected: string, e164: string, code: string): boolean {
    const actual = Buffer.from(this.hash(e164, code), 'hex');
    const wanted = Buffer.from(expected, 'hex');
    return actual.length === wanted.length && timingSafeEqual(actual, wanted);
  }
}
