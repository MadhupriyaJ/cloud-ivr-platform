import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Column, Entity, FindOptionsWhere, LessThan, LessThanOrEqual, PrimaryGeneratedColumn, Repository } from 'typeorm';
import { HmsAdapter, HmsReminderRow } from './hms/hms.types';
import { HmsAdapters } from './hms/hms-adapters';
import { AdapterDirectory, asDirectory } from '../integrations/per-domain-adapters';
import { scopedDomainId } from '../auth/domain-scope';

/** HMS adapters per hospital; `hospitals` lists them (absent in single-adapter tests: one unnamed hospital). */
type HmsSource = HmsAdapter | (AdapterDirectory<HmsAdapter> & { hospitals?(): Promise<Array<{ domainId: string; organizationName: string }>> });
import { SmsService } from '../notifications/sms.service';
import { renderTemplate, optOutIntent } from '../notifications/notification-templates';
import { AuditService } from '../audit/audit.service';
import { DataProtectionService } from '../data-protection/data-protection.service';
import { referenceOf } from './booking-reference';
import { toDateOnly, toTimeText } from './hospital.service';
import { maskPhone } from '../../common/masking';

@Entity({ name: 'NotificationLog' })
export class NotificationLogEntity {
  @PrimaryGeneratedColumn('uuid', { name: 'NotificationId' })
  notificationId!: string;

  @Column({ name: 'DedupeKey', type: 'nvarchar', length: 200 })
  dedupeKey!: string;

  @Column({ name: 'NotificationType', type: 'nvarchar', length: 40 })
  notificationType!: string;

  /** Hospital (domain) the message is about (015_domain_data.sql); its staff see it, others do not. */
  @Column({ name: 'DomainId', type: 'uniqueidentifier', nullable: true })
  domainId!: string | null;

  @Column({ name: 'Channel', type: 'nvarchar', length: 10 })
  channel!: 'sms' | 'whatsapp' | 'voice';

  @Column({ name: 'PatientId', type: 'nvarchar', length: 64, nullable: true })
  patientId!: string | null;

  @Column({ name: 'AppointmentId', type: 'nvarchar', length: 64, nullable: true })
  appointmentId!: string | null;

  @Column({ name: 'ToNumber', type: 'nvarchar', length: 32, nullable: true })
  toNumber!: string | null;

  @Column({ name: 'Body', type: 'nvarchar', length: 700, nullable: true })
  body!: string | null;

  @Column({ name: 'DltTemplateId', type: 'nvarchar', length: 40, nullable: true })
  dltTemplateId!: string | null;

  @Column({ name: 'Status', type: 'nvarchar', length: 30 })
  status!: string;

  @Column({ name: 'StatusReason', type: 'nvarchar', length: 200, nullable: true })
  statusReason!: string | null;

  @Column({ name: 'ProviderSid', type: 'nvarchar', length: 64, nullable: true })
  providerSid!: string | null;

  @Column({ name: 'Attempts', type: 'int', default: 0 })
  attempts!: number;

  @Column({ name: 'ScheduledFor', type: 'datetime2' })
  scheduledFor!: Date;

  @Column({ name: 'NextAttemptAt', type: 'datetime2', nullable: true })
  nextAttemptAt!: Date | null;

  @Column({ name: 'SentAt', type: 'datetime2', nullable: true })
  sentAt!: Date | null;

  @Column({ name: 'DeliveredAt', type: 'datetime2', nullable: true })
  deliveredAt!: Date | null;

  @Column({ name: 'CreatedAt', type: 'datetime2' })
  createdAt!: Date;

  @Column({ name: 'UpdatedAt', type: 'datetime2' })
  updatedAt!: Date;
}

export type ReminderSettings = {
  enabled: boolean;
  offsetsHours: number[];
  sweepMinutes: number;
  quietStartHour: number;
  quietEndHour: number;
  /** Hospital clock offset from UTC in minutes (India +330). */
  utcOffsetMinutes: number;
  voiceEnabled: boolean;
  maxAttempts: number;
  organizationName: string;
};

export function reminderSettings(env: NodeJS.ProcessEnv = process.env): ReminderSettings {
  const offsets = String(env.REMINDER_OFFSETS_HOURS || '24,2')
    .split(',')
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isFinite(value) && value > 0 && value <= 168);
  const [quietStart, quietEnd] = String(env.REMINDER_QUIET_HOURS || '21-8').split('-').map((value) => Number(value));
  const offsetText = String(env.HOSPITAL_UTC_OFFSET || '+05:30');
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(offsetText);
  return {
    enabled: (env.REMINDERS_ENABLED || 'false').trim().toLowerCase() === 'true',
    offsetsHours: offsets.length ? [...new Set(offsets)].sort((a, b) => b - a) : [24, 2],
    sweepMinutes: Math.min(Math.max(Number(env.REMINDER_SWEEP_MINUTES) || 5, 1), 60),
    quietStartHour: Number.isInteger(quietStart) && quietStart >= 0 && quietStart < 24 ? quietStart : 21,
    quietEndHour: Number.isInteger(quietEnd) && quietEnd >= 0 && quietEnd < 24 ? quietEnd : 8,
    utcOffsetMinutes: match ? (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) : 330,
    voiceEnabled: (env.REMINDER_VOICE_ENABLED || 'false').trim().toLowerCase() === 'true',
    maxAttempts: Math.min(Math.max(Number(env.REMINDER_MAX_ATTEMPTS) || 3, 1), 10),
    organizationName: (env.HOSPITAL_NAME || 'Hospital').trim(),
  };
}

/** UTC instant of a local appointment date + time. */
export function appointmentInstant(date: string, time: string, utcOffsetMinutes: number): Date {
  const utc = Date.parse(`${date}T${time.slice(0, 5)}:00Z`);
  return new Date(utc - utcOffsetMinutes * 60_000);
}

/** If `instant` falls in quiet hours (local), the next allowed time; otherwise null. */
export function quietHoursEnd(instant: Date, settings: Pick<ReminderSettings, 'quietStartHour' | 'quietEndHour' | 'utcOffsetMinutes'>): Date | null {
  const local = new Date(instant.getTime() + settings.utcOffsetMinutes * 60_000);
  const hour = local.getUTCHours();
  const { quietStartHour: start, quietEndHour: end } = settings;
  if (start === end) return null;
  const quiet = start < end ? hour >= start && hour < end : hour >= start || hour < end;
  if (!quiet) return null;
  const next = new Date(local);
  next.setUTCHours(end, 0, 0, 0);
  if (next <= local) next.setUTCDate(next.getUTCDate() + 1);
  return new Date(next.getTime() - settings.utcOffsetMinutes * 60_000);
}

const BACKOFF_MINUTES = [5, 15, 60];
/** No reminder closer than this to the appointment. */
const LAST_CALL_MS = 15 * 60_000;

export type VoiceCaller = (to: string, notificationId: string) => Promise<{ ok: true; sid: string } | { ok: false; error: string }>;

/**
 * Appointment reminders: a sweep creates one NotificationLog row per
 * appointment and offset (a unique dedupe key makes duplicates impossible,
 * also across instances), then sends due rows with retry and backoff.
 * Delivery receipts update the same rows.
 */
@Injectable()
export class RemindersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RemindersService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private voiceCaller: VoiceCaller | null = null;
  private statusCallbackUrl: () => string | undefined = () => {
    const base = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
    return base ? `${base}/api/notifications/sms/status` : undefined;
  };
  /** Phase 8 wraps the sweep in a distributed lock. */
  private runGuard: (task: () => Promise<void>) => Promise<void> = (task) => task();

  constructor(
    @InjectRepository(NotificationLogEntity) private readonly log: Repository<NotificationLogEntity>,
    @Inject(HmsAdapters) hms: HmsSource,
    private readonly sms: SmsService,
    private readonly audit: AuditService,
    @Optional() private readonly dataProtection?: DataProtectionService,
  ) {
    this.source = hms;
    this.hmsDirectory = asDirectory<HmsAdapter>(hms as HmsAdapter);
  }

  private readonly source: HmsSource;
  private readonly hmsDirectory: AdapterDirectory<HmsAdapter>;

  /** Every hospital to send reminders for, each through its own HMS. */
  private async hospitals(settings: ReminderSettings): Promise<Array<{ domainId: string | null; organizationName: string }>> {
    const list = (this.source as { hospitals?: () => Promise<Array<{ domainId: string; organizationName: string }>> }).hospitals;
    return list ? list.call(this.source) : [{ domainId: null, organizationName: settings.organizationName }];
  }

  onModuleInit(): void {
    this.dataProtection?.registerPurger('notification_log', async (cutoff) => (await this.log.delete({ createdAt: LessThan(cutoff) })).affected ?? 0);
    const settings = reminderSettings();
    if (!settings.enabled) {
      this.logger.log('Appointment reminders are off (REMINDERS_ENABLED=false).');
      return;
    }
    this.timer = setInterval(() => void this.tick(), settings.sweepMinutes * 60_000);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** TelephonyModule registers how to place reminder calls (avoids a module cycle). */
  useVoiceCaller(caller: VoiceCaller): void {
    this.voiceCaller = caller;
  }

  useRunGuard(guard: (task: () => Promise<void>) => Promise<void>): void {
    this.runGuard = guard;
  }

  async tick(now = new Date()): Promise<{ scheduled: number; processed: number }> {
    if (this.running) return { scheduled: 0, processed: 0 };
    this.running = true;
    let result = { scheduled: 0, processed: 0 };
    try {
      await this.runGuard(async () => {
        const scheduled = await this.schedule(now);
        const processed = await this.processDue(now);
        result = { scheduled, processed };
      });
    } catch (error) {
      this.logger.error(`Reminder run failed: ${String(error)}`);
    } finally {
      this.running = false;
    }
    return result;
  }

  /** Create rows for reminders that have become due. Returns rows created. */
  async schedule(now = new Date(), settings = reminderSettings()): Promise<number> {
    const local = new Date(now.getTime() + settings.utcOffsetMinutes * 60_000);
    const from = local.toISOString().slice(0, 10);
    const until = new Date(local.getTime() + (Math.max(...settings.offsetsHours) / 24 + 1) * 86_400_000).toISOString().slice(0, 10);
    let created = 0;
    for (const hospital of await this.hospitals(settings)) {
      // One hospital's HMS failing must not stop the others' reminders.
      try {
        const hms = await this.hmsDirectory.forDomain(hospital.domainId);
        const rows = await hms.listAppointmentsForReminders(from, until);
        for (const row of rows) created += await this.scheduleFor(row, now, settings, hospital);
      } catch (error) {
        this.logger.error(`Reminders for ${hospital.organizationName} failed: ${String(error)}`);
      }
    }
    return created;
  }

  private async scheduleFor(
    row: HmsReminderRow,
    now: Date,
    settings: ReminderSettings,
    hospital: { domainId: string | null; organizationName: string },
  ): Promise<number> {
    const at = appointmentInstant(row.appointmentDate, row.appointmentTime, settings.utcOffsetMinutes);
    if (at.getTime() - LAST_CALL_MS <= now.getTime()) return 0;
    // Offsets already due; only the nearest one is sent, the others are marked superseded.
    const due = settings.offsetsHours.filter((hours) => now.getTime() >= at.getTime() - hours * 3_600_000);
    if (!due.length) return 0;
    const nearest = Math.min(...due);
    let created = 0;
    for (const hours of due) {
      const channels: Array<'sms' | 'voice'> = ['sms'];
      if (settings.voiceEnabled && row.voiceOptIn && hours === nearest) channels.push('voice');
      for (const channel of channels) {
        const key = `appointment_reminder:${channel}:${row.appointmentId}:${hours}h:${row.appointmentDate}T${row.appointmentTime}`;
        if (await this.log.findOne({ where: { dedupeKey: key } })) continue;

        let status = 'queued';
        let reason: string | null = null;
        let nextAttemptAt: Date | null = now;
        if (hours !== nearest) {
          status = 'skipped';
          reason = 'superseded by a nearer reminder';
        } else if (row.smsOptIn === false && channel === 'sms') {
          status = 'skipped';
          reason = 'patient opted out';
        } else if (!this.sms.toE164(row.phoneNumber)) {
          status = 'skipped';
          reason = 'no valid mobile number';
        } else {
          const quietEnd = quietHoursEnd(now, settings);
          if (quietEnd) {
            if (quietEnd.getTime() >= at.getTime() - LAST_CALL_MS) {
              status = 'skipped';
              reason = 'quiet hours until too close to the appointment';
            } else {
              nextAttemptAt = quietEnd;
            }
          }
        }

        const rendered = renderTemplate('appointment_reminder', {
          org: hospital.organizationName,
          doctor: row.doctorName,
          department: row.departmentName,
          date: row.appointmentDate,
          time: row.appointmentTime,
          ref: referenceOf(row.appointmentCode),
        });
        try {
          await this.log.save(
            this.log.create({
              dedupeKey: key,
              notificationType: 'appointment_reminder',
              domainId: hospital.domainId,
              channel,
              patientId: row.patientId,
              appointmentId: row.appointmentId,
              toNumber: this.sms.toE164(row.phoneNumber),
              body: rendered.body,
              dltTemplateId: rendered.dltTemplateId,
              status,
              statusReason: reason,
              providerSid: null,
              attempts: 0,
              scheduledFor: new Date(at.getTime() - hours * 3_600_000),
              nextAttemptAt: status === 'queued' ? nextAttemptAt : null,
              sentAt: null,
              deliveredAt: null,
              createdAt: now,
              updatedAt: now,
            }),
          );
          if (status === 'queued') created += 1;
        } catch (error) {
          // Unique index: another instance created it first.
          this.logger.debug?.(`Reminder ${key} already exists: ${String(error)}`);
        }
      }
    }
    return created;
  }

  /** Send queued rows that are due. Returns rows attempted. */
  async processDue(now = new Date(), settings = reminderSettings()): Promise<number> {
    const due = await this.log.find({
      where: { status: 'queued', nextAttemptAt: LessThanOrEqual(now) } as FindOptionsWhere<NotificationLogEntity>,
      order: { nextAttemptAt: 'ASC' },
      take: 50,
    });
    let processed = 0;
    for (const item of due) {
      // Claim the row; only one instance gets affected = 1.
      const claim = await this.log.update({ notificationId: item.notificationId, status: 'queued' }, { status: 'sending', updatedAt: now });
      if ((claim.affected ?? 0) !== 1) continue;
      processed += 1;
      const attempts = item.attempts + 1;
      const result = item.channel === 'voice' ? await this.placeCall(item) : await this.sendSms(item);
      if (result.ok) {
        await this.log.update(
          { notificationId: item.notificationId },
          { status: 'sent', providerSid: result.sid, attempts, sentAt: now, statusReason: null, nextAttemptAt: null, updatedAt: now },
        );
        continue;
      }
      const permanent = result.permanent || attempts >= settings.maxAttempts;
      await this.log.update(
        { notificationId: item.notificationId },
        {
          status: permanent ? (result.permanent ? 'skipped' : 'failed') : 'queued',
          statusReason: result.error.slice(0, 200),
          attempts,
          nextAttemptAt: permanent ? null : new Date(now.getTime() + BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)] * 60_000),
          updatedAt: now,
        },
      );
    }
    return processed;
  }

  private async sendSms(item: NotificationLogEntity): Promise<{ ok: true; sid: string } | { ok: false; error: string; permanent?: boolean }> {
    const result = await this.sms.send(item.toNumber || '', item.body || '', {
      statusCallback: this.statusCallbackUrl(),
      templateKey: item.notificationType,
      vars: this.sms.channel === 'whatsapp' ? await this.reminderVars(item) : undefined,
    });
    if (result.status === 'sent') return { ok: true, sid: result.sid };
    if (result.status === 'skipped') return { ok: false, error: result.reason, permanent: true };
    return { ok: false, error: result.error };
  }

  /**
   * WhatsApp needs the reminder's values, not its text: they are read again
   * from the appointment (and so are current) when the reminder goes out.
   */
  private async reminderVars(item: NotificationLogEntity): Promise<Record<string, string> | undefined> {
    if (!item.appointmentId) return undefined;
    const hms = await this.hmsDirectory.forDomain(item.domainId);
    const appointment: any = await hms.getAppointment(item.appointmentId).catch(() => null);
    if (!appointment) return undefined;
    const patient = item.patientId && hms.getPatient ? await hms.getPatient(item.patientId).catch(() => null) : null;
    const settings = reminderSettings();
    const hospital = (await this.hospitals(settings)).find((entry) => entry.domainId && item.domainId && entry.domainId.toLowerCase() === item.domainId.toLowerCase());
    return {
      org: hospital?.organizationName ?? settings.organizationName,
      patient: patient?.fullName || appointment.patientName || '',
      doctor: appointment.doctorName || '',
      department: appointment.departmentName || '',
      date: appointment.appointmentDate ? toDateOnly(appointment.appointmentDate) : '',
      time: appointment.appointmentTime ? toTimeText(appointment.appointmentTime).slice(0, 5) : '',
      ref: referenceOf(appointment.appointmentCode),
    };
  }

  private async placeCall(item: NotificationLogEntity): Promise<{ ok: true; sid: string } | { ok: false; error: string; permanent?: boolean }> {
    if (!this.voiceCaller) return { ok: false, error: 'Voice reminders are not available.', permanent: true };
    return this.voiceCaller(item.toNumber || '', item.notificationId);
  }

  /**
   * Send one SMS now and keep it in NotificationLog (status, provider id,
   * delivery receipt). The dedupe key makes it at-most-once across calls
   * and instances: the same booking confirmation is never texted twice.
   */
  async sendTracked(input: {
    type: string;
    dedupeKey: string;
    to: string;
    body: string;
    patientId?: string | null;
    appointmentId?: string | null;
    /** Hospital (domain) the message is about. */
    domainId?: string | null;
    /** Template values, needed when messages go out on WhatsApp. */
    vars?: Record<string, string>;
  }): Promise<'sent' | 'already_sent' | 'skipped' | 'failed'> {
    const to = this.sms.toE164(input.to);
    const now = new Date();
    if (await this.log.findOne({ where: { dedupeKey: input.dedupeKey } })) return 'already_sent';
    let row: NotificationLogEntity;
    try {
      row = await this.log.save(
        this.log.create({
          dedupeKey: input.dedupeKey,
          notificationType: input.type,
          domainId: input.domainId ?? null,
          channel: this.sms.channel ?? 'sms',
          patientId: input.patientId ?? null,
          appointmentId: input.appointmentId ?? null,
          toNumber: to,
          body: input.body.slice(0, 700),
          dltTemplateId: this.sms.channel === 'whatsapp' ? null : (this.sms.dltTemplateId?.(input.type) ?? null),
          status: 'sending',
          statusReason: null,
          providerSid: null,
          attempts: 1,
          scheduledFor: now,
          nextAttemptAt: null,
          sentAt: null,
          deliveredAt: null,
          createdAt: now,
          updatedAt: now,
        }),
      );
    } catch {
      // Unique key: another request is sending it.
      return 'already_sent';
    }
    if (!to) {
      await this.log.update({ notificationId: row.notificationId }, { status: 'skipped', statusReason: 'no valid mobile number', updatedAt: now });
      return 'skipped';
    }
    const result = await this.sms.send(to, input.body, { statusCallback: this.statusCallbackUrl(), templateKey: input.type, vars: input.vars });
    if (result.status === 'sent') {
      await this.log.update({ notificationId: row.notificationId }, { status: 'sent', providerSid: result.sid, sentAt: new Date(), updatedAt: new Date() });
      return 'sent';
    }
    await this.log.update(
      { notificationId: row.notificationId },
      {
        status: result.status === 'skipped' ? 'skipped' : 'failed',
        statusReason: (result.status === 'skipped' ? result.reason : result.error).slice(0, 200),
        updatedAt: new Date(),
      },
    );
    return result.status === 'skipped' ? 'skipped' : 'failed';
  }

  /** Twilio message status callback. */
  async onDeliveryStatus(providerSid: string, status: string, errorCode?: string): Promise<void> {
    if (!providerSid) return;
    const row = await this.log.findOne({ where: { providerSid } });
    if (!row) return;
    const now = new Date();
    if (status === 'delivered' || status === 'completed') {
      await this.log.update({ notificationId: row.notificationId }, { status: 'delivered', deliveredAt: now, updatedAt: now });
    } else if (['undelivered', 'failed', 'busy', 'no-answer', 'canceled'].includes(status)) {
      await this.log.update(
        { notificationId: row.notificationId },
        { status: status === 'failed' || status === 'undelivered' ? status : 'undelivered', statusReason: errorCode ? `provider error ${errorCode}` : status, updatedAt: now },
      );
    }
  }

  /** Inbound SMS: STOP / START keywords change the sender's reminder preference. */
  async onInboundSms(from: string, text: string): Promise<'stop' | 'start' | null> {
    const intent = optOutIntent(text);
    if (!intent) return null;
    const digits = String(from || '').replace(/\D/g, '').slice(-10);
    if (digits.length !== 10) return null;
    // STOP is about the phone number: it opts that mobile out at every hospital (setPreferenceByPhone).
    const patients = await (await this.hmsDirectory.forDomain(null)).findPatientByPhone(digits).catch(() => null);
    await this.setPreferenceByPhone(digits, intent === 'stop' ? { smsOptIn: false } : { smsOptIn: true });
    this.audit.record({
      action: intent === 'stop' ? 'notifications.opt_out' : 'notifications.opt_in',
      resourceType: 'patient',
      resourceId: patients?.patientId ?? '-',
      category: 'data_change',
      actor: { type: 'caller', id: maskPhone(from) },
    });
    return intent;
  }

  /** Staff change a patient's preferences. Database provider only. */
  async setPreferences(patientId: string, prefs: { smsOptIn?: boolean; voiceOptIn?: boolean }): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (prefs.smsOptIn !== undefined) {
      params.push(prefs.smsOptIn ? 1 : 0);
      sets.push(`SmsOptIn = @${params.length - 1}`, `OptedOutAt = ${prefs.smsOptIn ? 'NULL' : 'SYSUTCDATETIME()'}`);
    }
    if (prefs.voiceOptIn !== undefined) {
      params.push(prefs.voiceOptIn ? 1 : 0);
      sets.push(`VoiceReminderOptIn = @${params.length - 1}`);
    }
    if (!sets.length) return;
    params.push(patientId);
    await this.log.query(`UPDATE dbo.Patients SET ${sets.join(', ')} WHERE PatientId = @${params.length - 1}`, params);
    this.audit.record({ action: 'notifications.preferences_changed', resourceType: 'patient', resourceId: patientId, category: 'data_change', metadata: prefs });
  }

  private async setPreferenceByPhone(last10: string, prefs: { smsOptIn: boolean }): Promise<void> {
    await this.log.query(
      `UPDATE dbo.Patients SET SmsOptIn = @0, OptedOutAt = ${prefs.smsOptIn ? 'NULL' : 'SYSUTCDATETIME()'} WHERE PhoneNumber LIKE @1`,
      [prefs.smsOptIn ? 1 : 0, `%${last10}`],
    );
    if (!prefs.smsOptIn) {
      // Reminders already queued for this number are not sent.
      await this.log.query(
        "UPDATE NotificationLog SET Status = 'skipped', StatusReason = 'patient opted out', NextAttemptAt = NULL WHERE Status = 'queued' AND Channel = 'sms' AND ToNumber LIKE @0",
        [`%${last10}`],
      );
    }
  }

  async list(filter: { status?: string; limit?: number } = {}): Promise<NotificationLogEntity[]> {
    const where: FindOptionsWhere<NotificationLogEntity> = {};
    if (filter.status) where.status = filter.status;
    // Hospital staff see their own hospital's messages; the super admin sees all.
    const scope = scopedDomainId();
    if (scope) where.domainId = scope;
    const rows = await this.log.find({ where, order: { createdAt: 'DESC' }, take: Math.min(Math.max(filter.limit ?? 100, 1), 500) });
    return rows.map((row) => ({ ...row, toNumber: maskPhone(row.toNumber) }));
  }

  /** TwiML text for a reminder call. */
  async reminderForCall(notificationId: string): Promise<NotificationLogEntity | null> {
    return this.log.findOne({ where: { notificationId } });
  }
}
