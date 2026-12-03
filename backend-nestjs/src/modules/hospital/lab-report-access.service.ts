import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac, randomInt } from 'crypto';
import { Column, Entity, LessThan, PrimaryGeneratedColumn, Repository } from 'typeorm';
import { HmsAdapter, HmsPatient } from './hms/hms.types';
import { HmsAdapters } from './hms/hms-adapters';
import { AdapterDirectory, asDirectory } from '../integrations/per-domain-adapters';
import { SmsService } from '../notifications/sms.service';
import { AuditService } from '../audit/audit.service';
import { RateLimiterService } from '../../common/rate-limiter';
import { DataProtectionService } from '../data-protection/data-protection.service';
import { derivedKey, randomToken, safeEqual, sha256Hex } from '../auth/auth-crypto';
import { toDateOnly } from './hospital.service';

@Entity({ name: 'OtpChallenges' })
export class OtpChallengeEntity {
  @PrimaryGeneratedColumn('uuid', { name: 'ChallengeId' })
  challengeId!: string;

  @Column({ name: 'PatientId', type: 'nvarchar', length: 64 })
  patientId!: string;

  @Column({ name: 'Purpose', type: 'nvarchar', length: 40 })
  purpose!: string;

  @Column({ name: 'CodeHash', type: 'char', length: 64 })
  codeHash!: string;

  @Column({ name: 'ConversationId', type: 'uniqueidentifier', nullable: true })
  conversationId!: string | null;

  @Column({ name: 'Attempts', type: 'int', default: 0 })
  attempts!: number;

  @Column({ name: 'ExpiresAt', type: 'datetime2' })
  expiresAt!: Date;

  @Column({ name: 'VerifiedAt', type: 'datetime2', nullable: true })
  verifiedAt!: Date | null;

  @Column({ name: 'CreatedAt', type: 'datetime2' })
  createdAt!: Date;
}

@Entity({ name: 'ReportAccessLinks' })
export class ReportAccessLinkEntity {
  @PrimaryGeneratedColumn('uuid', { name: 'LinkId' })
  linkId!: string;

  @Column({ name: 'TokenHash', type: 'char', length: 64 })
  tokenHash!: string;

  @Column({ name: 'PatientId', type: 'nvarchar', length: 64 })
  patientId!: string;

  @Column({ name: 'PatientCode', type: 'nvarchar', length: 64 })
  patientCode!: string;

  /** Hospital (domain) whose HMS holds the report (015_domain_data.sql). */
  @Column({ name: 'DomainId', type: 'uniqueidentifier', nullable: true })
  domainId!: string | null;

  @Column({ name: 'ConversationId', type: 'uniqueidentifier', nullable: true })
  conversationId!: string | null;

  @Column({ name: 'ExpiresAt', type: 'datetime2' })
  expiresAt!: Date;

  @Column({ name: 'MaxViews', type: 'int', default: 3 })
  maxViews!: number;

  @Column({ name: 'ViewCount', type: 'int', default: 0 })
  viewCount!: number;

  @Column({ name: 'FailedChecks', type: 'int', default: 0 })
  failedChecks!: number;

  @Column({ name: 'RevokedAt', type: 'datetime2', nullable: true })
  revokedAt!: Date | null;

  @Column({ name: 'LastViewedAt', type: 'datetime2', nullable: true })
  lastViewedAt!: Date | null;

  @Column({ name: 'CreatedAt', type: 'datetime2' })
  createdAt!: Date;
}

export function reportPolicy() {
  const number = (name: string, fallback: number, min: number, max: number) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
  };
  return {
    otpTtlMinutes: number('REPORT_OTP_TTL_MINUTES', 5, 1, 30),
    otpMaxAttempts: number('REPORT_OTP_MAX_ATTEMPTS', 3, 1, 10),
    otpPerPatientPerHour: number('REPORT_OTP_PER_HOUR', 3, 1, 20),
    linkTtlHours: number('REPORT_LINK_TTL_HOURS', 24, 1, 168),
    linkMaxViews: number('REPORT_LINK_MAX_VIEWS', 3, 1, 20),
    linkMaxFailedChecks: 5,
  };
}

export type ViewResult =
  | { state: 'ask_dob' }
  | { state: 'reports'; patientName: string; reports: Array<{ test: string; status: string; date: string | null; result: string | null }> }
  | { state: 'invalid' }
  | { state: 'wrong_dob'; attemptsLeft: number };

/**
 * Lab results are never read over the phone. A verified caller gets a
 * one-time code by SMS on their registered number; when they read it back,
 * an expiring link to the report page is texted to the same number. The
 * page asks for the date of birth (when on file) before showing anything.
 */
@Injectable()
export class LabReportAccessService implements OnModuleInit {
  private readonly logger = new Logger(LabReportAccessService.name);

  constructor(
    @InjectRepository(OtpChallengeEntity) private readonly otps: Repository<OtpChallengeEntity>,
    @InjectRepository(ReportAccessLinkEntity) private readonly links: Repository<ReportAccessLinkEntity>,
    @Inject(HmsAdapters) hms: HmsAdapter | AdapterDirectory<HmsAdapter>,
    private readonly sms: SmsService,
    private readonly audit: AuditService,
    private readonly rateLimiter: RateLimiterService,
    @Optional() private readonly dataProtection?: DataProtectionService,
  ) {
    this.hmsDirectory = asDirectory(hms);
  }

  private readonly hmsDirectory: AdapterDirectory<HmsAdapter>;

  onModuleInit(): void {
    this.dataProtection?.registerPurger('otp_challenges', async (cutoff) => (await this.otps.delete({ createdAt: LessThan(cutoff) })).affected ?? 0);
    this.dataProtection?.registerPurger('report_links', async (cutoff) => (await this.links.delete({ expiresAt: LessThan(cutoff) })).affected ?? 0);
  }

  get available(): boolean {
    return this.sms.isConfigured;
  }

  /** Text a 6-digit code to the patient's registered mobile. */
  async requestOtp(patient: HmsPatient, conversationId?: string): Promise<Record<string, unknown>> {
    const policy = reportPolicy();
    const cooldown = await this.rateLimiter.hit(`report-otp-cooldown:${patient.patientId}`, 1, 30_000);
    const hourly = await this.rateLimiter.hit(`report-otp:${patient.patientId}`, policy.otpPerPatientPerHour, 3_600_000);
    if (!cooldown.allowed || !hourly.allowed) {
      this.audit.record({ action: 'lab_report.otp_requested', resourceType: 'patient', resourceId: patient.patientId, outcome: 'denied', category: 'security', actor: { type: 'caller', id: `conversation:${conversationId ?? '-'}` }, metadata: { reason: 'rate_limited' } });
      return { ok: false, rate_limited: true, error: 'Too many codes requested. Ask the caller to try again later, or offer a staff member.' };
    }

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const now = new Date();
    await this.otps.save(
      this.otps.create({
        patientId: patient.patientId,
        purpose: 'lab_report',
        codeHash: this.hashCode(patient.patientId, code),
        conversationId: conversationId ?? null,
        attempts: 0,
        expiresAt: new Date(now.getTime() + policy.otpTtlMinutes * 60_000),
        verifiedAt: null,
        createdAt: now,
      }),
    );
    const sent = await this.sms.send(
      patient.phoneNumber,
      `${code} is your one-time code to receive your lab report link. Valid for ${policy.otpTtlMinutes} minutes. Do not share it.`,
      { templateKey: 'lab_otp', vars: { code } },
    );
    this.audit.record({ action: 'lab_report.otp_requested', resourceType: 'patient', resourceId: patient.patientId, outcome: sent.status === 'sent' ? 'success' : 'failure', category: 'security', actor: { type: 'caller', id: `conversation:${conversationId ?? '-'}` }, metadata: { sms: sent.status } });
    if (sent.status !== 'sent') return { ok: false, error: 'The code could not be sent. Offer a staff member.' };
    return { ok: true, otp_sent: true, message: `A 6-digit code was sent by ${this.sms.channelLabel ?? 'SMS'} to the registered mobile. Ask the caller to read it out.` };
  }

  /** Check the code; on success text the report link. */
  /** `domainId`: the hospital of the call; the link reads the report from that hospital's HMS. */
  async verifyOtpAndSendLink(patient: HmsPatient, code: string, conversationId?: string, appBaseUrl = publicAppUrl(), domainId?: string): Promise<Record<string, unknown>> {
    const policy = reportPolicy();
    const digits = String(code || '').replace(/\D/g, '');
    const challenge = (await this.otps.find({ where: { patientId: patient.patientId, purpose: 'lab_report' }, order: { createdAt: 'DESC' }, take: 1 }))[0];
    const now = new Date();
    if (!challenge || challenge.verifiedAt || challenge.expiresAt <= now || challenge.attempts >= policy.otpMaxAttempts) {
      return { ok: false, expired: true, error: 'No valid code. Offer to send a new one.' };
    }
    const matches = digits.length === 6 && safeEqual(this.hashCode(patient.patientId, digits), challenge.codeHash);
    if (!matches) {
      const attempts = challenge.attempts + 1;
      await this.otps.update({ challengeId: challenge.challengeId }, { attempts });
      this.audit.record({ action: 'lab_report.otp_verify', resourceType: 'patient', resourceId: patient.patientId, outcome: 'failure', category: 'security', actor: { type: 'caller', id: `conversation:${conversationId ?? '-'}` }, metadata: { attemptsLeft: policy.otpMaxAttempts - attempts } });
      return { ok: false, verified: false, attempts_left: Math.max(0, policy.otpMaxAttempts - attempts) };
    }
    await this.otps.update({ challengeId: challenge.challengeId }, { verifiedAt: now, attempts: challenge.attempts + 1 });

    const token = randomToken(32);
    await this.links.save(
      this.links.create({
        tokenHash: sha256Hex(token),
        patientId: patient.patientId,
        patientCode: patient.patientCode,
        domainId: domainId ?? null,
        conversationId: conversationId ?? null,
        expiresAt: new Date(now.getTime() + policy.linkTtlHours * 3_600_000),
        maxViews: policy.linkMaxViews,
        viewCount: 0,
        failedChecks: 0,
        revokedAt: null,
        lastViewedAt: null,
        createdAt: now,
      }),
    );
    const link = `${appBaseUrl.replace(/\/+$/, '')}/api/reports/view/${token}`;
    const sent = await this.sms.send(patient.phoneNumber, `Your lab report link (valid ${policy.linkTtlHours} hours): ${link}`, {
      templateKey: 'lab_link',
      vars: { hours: policy.linkTtlHours, link },
    });
    this.audit.record({ action: 'lab_report.link_sent', resourceType: 'patient', resourceId: patient.patientId, outcome: sent.status === 'sent' ? 'success' : 'failure', category: 'data_access', actor: { type: 'caller', id: `conversation:${conversationId ?? '-'}` }, metadata: { sms: sent.status, linkHours: policy.linkTtlHours } });
    if (sent.status !== 'sent') return { ok: false, error: 'The link could not be sent. Offer a staff member.' };
    return { ok: true, verified: true, link_sent: true, message: `The secure report link was sent by ${this.sms.channelLabel ?? 'SMS'}. Do not read any results aloud.` };
  }

  /**
   * Report page access. `dateOfBirth` is required when the patient has one
   * on file. Every view, wrong answer and refusal is audited.
   */
  async view(token: string, dateOfBirth?: string): Promise<ViewResult> {
    const policy = reportPolicy();
    const link = token && token.length >= 20 ? await this.links.findOne({ where: { tokenHash: sha256Hex(token) } }) : null;
    const now = new Date();
    if (!link || link.revokedAt || link.expiresAt <= now || link.viewCount >= link.maxViews || link.failedChecks >= policy.linkMaxFailedChecks) {
      this.audit.record({ action: 'lab_report.view', resourceType: 'report_link', resourceId: link?.linkId ?? '-', outcome: 'denied', category: 'security', actor: { type: 'anonymous' } });
      return { state: 'invalid' };
    }
    const hms = await this.hmsDirectory.forDomain(link.domainId);
    const patient = await hms.getPatient(link.patientId).catch(() => null);
    if (patient?.dateOfBirth) {
      if (!dateOfBirth) return { state: 'ask_dob' };
      if (String(dateOfBirth).slice(0, 10) !== toDateOnly(patient.dateOfBirth)) {
        const failedChecks = link.failedChecks + 1;
        await this.links.update({ linkId: link.linkId }, { failedChecks, revokedAt: failedChecks >= policy.linkMaxFailedChecks ? now : null });
        this.audit.record({ action: 'lab_report.view', resourceType: 'report_link', resourceId: link.linkId, outcome: 'failure', category: 'security', actor: { type: 'anonymous' }, metadata: { reason: 'wrong_dob' } });
        return { state: 'wrong_dob', attemptsLeft: Math.max(0, policy.linkMaxFailedChecks - failedChecks) };
      }
    }
    const reports = await hms.getLabReports(link.patientCode);
    await this.links.update({ linkId: link.linkId }, { viewCount: link.viewCount + 1, lastViewedAt: now });
    this.audit.record({ action: 'lab_report.view', resourceType: 'patient', resourceId: link.patientId, category: 'data_access', actor: { type: 'caller', id: `link:${link.linkId}` }, metadata: { reports: reports.length } });
    return {
      state: 'reports',
      patientName: patient?.fullName ?? '',
      reports: reports.slice(0, 20).map((report) => ({
        test: report.testName,
        status: report.reportStatus,
        date: report.reportDate ? toDateOnly(report.reportDate as any) : null,
        // Results only for finished reports.
        result: isReady(report.reportStatus) ? report.resultSummary : null,
      })),
    };
  }

  private hashCode(patientId: string, code: string): string {
    // Keyed, so a leaked table cannot be brute-forced back to codes offline.
    return createHmac('sha256', derivedKey('report-otp')).update(`${patientId}:${code}`).digest('hex');
  }
}

export function isReady(status: string): boolean {
  return /^(ready|completed|complete|final|available|released)$/i.test(String(status || '').trim());
}

export function publicAppUrl(): string {
  return (process.env.PUBLIC_APP_URL || process.env.PUBLIC_BASE_URL || '').trim();
}
