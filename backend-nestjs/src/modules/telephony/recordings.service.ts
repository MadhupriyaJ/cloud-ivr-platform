import { Injectable, Logger, NotFoundException, OnModuleInit, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Column, Entity, In, IsNull, LessThan, PrimaryGeneratedColumn, Repository } from 'typeorm';
import { CallSessionEntity } from './call-session.entity';
import { TwilioService } from './twilio.service';
import { AuditService } from '../audit/audit.service';
import { DataProtectionService } from '../data-protection/data-protection.service';
import { maskPhone } from '../../common/masking';

/** Metadata of a recording kept at Twilio (009). No audio and no media URL is stored. */
@Entity({ name: 'CallRecordings' })
export class CallRecordingEntity {
  @PrimaryGeneratedColumn('uuid', { name: 'RecordingId' })
  recordingId!: string;

  @Column({ name: 'CallSid', type: 'nvarchar', length: 120 })
  callSid!: string;

  @Column({ name: 'RecordingSid', type: 'nvarchar', length: 64 })
  recordingSid!: string;

  @Column({ name: 'Status', type: 'nvarchar', length: 30 })
  status!: string;

  @Column({ name: 'DurationSeconds', type: 'int', nullable: true })
  durationSeconds!: number | null;

  @Column({ name: 'Channels', type: 'int', nullable: true })
  channels!: number | null;

  @Column({ name: 'StorageProvider', type: 'nvarchar', length: 30, default: 'twilio' })
  storageProvider!: string;

  @Column({ name: 'StartedAt', type: 'datetime2' })
  startedAt!: Date;

  @Column({ name: 'CompletedAt', type: 'datetime2', nullable: true })
  completedAt!: Date | null;

  @Column({ name: 'DeletedAt', type: 'datetime2', nullable: true })
  deletedAt!: Date | null;

  @Column({ name: 'DeletedBy', type: 'nvarchar', length: 120, nullable: true })
  deletedBy!: string | null;

  @Column({ name: 'DeleteReason', type: 'nvarchar', length: 80, nullable: true })
  deleteReason!: string | null;

  @Column({ name: 'CreatedAt', type: 'datetime2' })
  createdAt!: Date;

  @Column({ name: 'UpdatedAt', type: 'datetime2' })
  updatedAt!: Date;
}

export type ConsentDecision = 'granted' | 'declined' | 'no_response';
export type ConsentMethod = 'dtmf' | 'speech' | 'timeout';

/** "yes" / "ஆம்" / "sari" count as consent; anything else does not. */
export function speechConsent(text: string | null | undefined): ConsentDecision | null {
  const value = String(text || '').toLowerCase().trim();
  if (!value) return null;
  if (/\b(no|don'?t|do not|nahi|illa|vendam)\b|இல்லை|வேண்டாம்/.test(value)) return 'declined';
  if (/\b(yes|ok|okay|sure|allow|agree|sari|seri|aam|haan)\b|ஆம்|சரி|ஒப்புக்கொள்/.test(value)) return 'granted';
  return null;
}

/**
 * Call recordings: consent bookkeeping, Twilio status callbacks, authorised
 * playback/download through the backend, deletion and retention.
 */
@Injectable()
export class RecordingsService implements OnModuleInit {
  private readonly logger = new Logger(RecordingsService.name);

  constructor(
    @InjectRepository(CallRecordingEntity) private readonly recordings: Repository<CallRecordingEntity>,
    @InjectRepository(CallSessionEntity) private readonly calls: Repository<CallSessionEntity>,
    private readonly twilio: TwilioService,
    private readonly audit: AuditService,
    @Optional() private readonly dataProtection?: DataProtectionService,
  ) {}

  onModuleInit(): void {
    this.dataProtection?.registerPurger('call_recordings', (cutoff) => this.purgeOlderThan(cutoff));
  }

  /**
   * Store the caller's decision; start recording only when it is `granted`.
   * Idempotent: a repeated webhook does not start a second recording.
   */
  async recordConsent(callSid: string, decision: ConsentDecision, method: ConsentMethod, statusCallbackUrl: string): Promise<{ recording: boolean }> {
    const call = await this.calls.findOne({ where: { callSid } });
    if (call?.recordingConsent) {
      return { recording: call.recordingConsent === 'granted' };
    }
    await this.calls.update({ callSid }, { recordingConsent: decision, recordingConsentAt: new Date(), recordingConsentMethod: method });
    this.audit.record({
      action: 'recording.consent',
      resourceType: 'call_session',
      resourceId: callSid,
      category: 'call',
      actor: { type: 'caller', id: maskPhone(call?.fromNumber) || callSid },
      metadata: { decision, method },
    });
    if (decision !== 'granted') return { recording: false };

    const started = await this.twilio.startRecording(callSid, statusCallbackUrl);
    if (!started.ok) {
      this.logger.error(`Recording could not start for ${callSid}: ${started.error}`);
      return { recording: false };
    }
    await this.upsert(callSid, started.recordingSid, 'in-progress');
    return { recording: true };
  }

  /** Twilio RecordingStatusCallback. Duplicate deliveries update the same row. */
  async onStatus(input: { callSid: string; recordingSid: string; status: string; durationSeconds?: number; channels?: number }): Promise<void> {
    if (!/^RE[0-9a-f]{32}$/i.test(input.recordingSid)) return;
    const call = await this.calls.findOne({ where: { callSid: input.callSid } });
    if (call && call.recordingConsent !== 'granted') {
      // A recording we did not ask for (e.g. started in the Twilio console without consent): remove it.
      this.logger.error(`Recording ${input.recordingSid} on ${input.callSid} has no consent on file; deleting it.`);
      await this.twilio.deleteRecording(input.recordingSid);
      await this.upsert(input.callSid, input.recordingSid, 'deleted', { deleteReason: 'no_consent' });
      return;
    }
    await this.upsert(input.callSid, input.recordingSid, input.status, {
      durationSeconds: Number.isFinite(input.durationSeconds) ? input.durationSeconds : undefined,
      channels: Number.isFinite(input.channels) ? input.channels : undefined,
    });
  }

  /** Recordings of one domain's calls (null = all). */
  async list(limit = 100, domainId: string | null = null): Promise<Array<CallRecordingEntity & { fromNumber: string; startedCallAt: Date | null }>> {
    // Recordings belong to calls, and calls to domains: read more, then keep this domain's.
    const take = Math.min(Math.max(limit, 1), 500);
    const candidates = await this.recordings.find({ where: { deletedAt: IsNull() }, order: { createdAt: 'DESC' }, take: domainId ? take * 4 : take });
    const calls = candidates.length ? await this.calls.find({ where: { callSid: In(candidates.map((row) => row.callSid)) } }) : [];
    const rows = (domainId ? candidates.filter((row) => sameDomain(calls.find((call) => call.callSid === row.callSid)?.domainId, domainId)) : candidates).slice(0, take);
    const bySid = new Map(calls.map((call) => [call.callSid, call]));
    return rows.map((row) => ({
      ...row,
      // Staff lists show the caller masked; the call log keeps the full number.
      fromNumber: maskPhone(bySid.get(row.callSid)?.fromNumber),
      startedCallAt: bySid.get(row.callSid)?.startedAt ?? null,
    }));
  }

  /** Domain of the call a recording belongs to (null if unknown). */
  async domainOf(recordingId: string): Promise<string | null> {
    const row = await this.recordings.findOne({ where: { recordingId } });
    if (!row) return null;
    return (await this.calls.findOne({ where: { callSid: row.callSid } }))?.domainId ?? null;
  }

  /** Audio stream for an authorised user; every access is audited. */
  async media(recordingId: string, purpose: 'play' | 'download'): Promise<{ body: ReadableStream<Uint8Array> | null; contentType: string; recordingSid: string }> {
    const row = await this.recordings.findOne({ where: { recordingId } });
    if (!row || row.deletedAt) throw new NotFoundException('Recording not found.');
    if (row.status !== 'completed') throw new NotFoundException('Recording is not ready.');
    const response = await this.twilio.fetchRecording(row.recordingSid, 'mp3').catch((error) => {
      throw new ServiceUnavailableException(`Recording storage unavailable: ${String(error?.message || error)}`);
    });
    this.audit.record({
      action: purpose === 'play' ? 'recording.play' : 'recording.download',
      resourceType: 'recording',
      resourceId: row.recordingId,
      category: 'data_access',
      outcome: response.ok ? 'success' : 'failure',
      metadata: { callSid: row.callSid, status: response.status },
    });
    if (!response.ok) throw new ServiceUnavailableException(`Recording storage returned ${response.status}.`);
    return { body: response.body, contentType: response.headers.get('content-type') || 'audio/mpeg', recordingSid: row.recordingSid };
  }

  async delete(recordingId: string, actor: string, reason = 'staff_request'): Promise<void> {
    const row = await this.recordings.findOne({ where: { recordingId } });
    if (!row || row.deletedAt) throw new NotFoundException('Recording not found.');
    const result = await this.twilio.deleteRecording(row.recordingSid);
    this.audit.record({
      action: 'recording.delete',
      resourceType: 'recording',
      resourceId: row.recordingId,
      category: 'data_change',
      outcome: result.ok ? 'success' : 'failure',
      metadata: { reason, error: result.error },
    });
    if (!result.ok) throw new ServiceUnavailableException(`Recording could not be deleted at Twilio: ${result.error}`);
    await this.recordings.update({ recordingId }, { status: 'deleted', deletedAt: new Date(), deletedBy: actor.slice(0, 120), deleteReason: reason.slice(0, 80), updatedAt: new Date() });
  }

  /** Retention: delete at Twilio first; rows whose Twilio delete fails are retried next run. */
  async purgeOlderThan(cutoff: Date): Promise<number> {
    const due = await this.recordings.find({ where: { deletedAt: IsNull(), createdAt: LessThan(cutoff) }, take: 500 });
    let deleted = 0;
    for (const row of due) {
      const result = await this.twilio.deleteRecording(row.recordingSid);
      if (!result.ok) {
        this.logger.warn(`Retention: recording ${row.recordingSid} not deleted (${result.error}); will retry.`);
        continue;
      }
      await this.recordings.update(
        { recordingId: row.recordingId },
        { status: 'deleted', deletedAt: new Date(), deletedBy: 'retention', deleteReason: 'retention', updatedAt: new Date() },
      );
      deleted += 1;
    }
    return deleted;
  }

  private async upsert(
    callSid: string,
    recordingSid: string,
    status: string,
    extra: { durationSeconds?: number; channels?: number; deleteReason?: string } = {},
  ): Promise<void> {
    const now = new Date();
    const existing = await this.recordings.findOne({ where: { recordingSid } });
    if (existing) {
      if (existing.deletedAt) return;
      await this.recordings.update(
        { recordingId: existing.recordingId },
        {
          status,
          durationSeconds: extra.durationSeconds ?? existing.durationSeconds,
          channels: extra.channels ?? existing.channels,
          completedAt: status === 'completed' ? existing.completedAt ?? now : existing.completedAt,
          deletedAt: status === 'deleted' ? now : null,
          deleteReason: extra.deleteReason ?? existing.deleteReason,
          updatedAt: now,
        },
      );
      return;
    }
    await this.recordings.save(
      this.recordings.create({
        callSid,
        recordingSid,
        status,
        durationSeconds: extra.durationSeconds ?? null,
        channels: extra.channels ?? null,
        storageProvider: 'twilio',
        startedAt: now,
        completedAt: status === 'completed' ? now : null,
        deletedAt: status === 'deleted' ? now : null,
        deletedBy: status === 'deleted' ? 'system' : null,
        deleteReason: extra.deleteReason ?? null,
        createdAt: now,
        updatedAt: now,
      }),
    );
  }
}

function sameDomain(a: string | null | undefined, b: string): boolean {
  return Boolean(a) && String(a).toLowerCase() === b.toLowerCase();
}
