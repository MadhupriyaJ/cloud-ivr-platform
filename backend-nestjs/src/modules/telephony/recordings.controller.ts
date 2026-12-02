import { Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Readable } from 'stream';
import { RecordingsService } from './recordings.service';
import { CurrentUser, Principal, RequirePermissions } from '../auth/auth.decorators';
import { assertInScope, scopedDomainId } from '../auth/domain-scope';
import { Audit } from '../audit/audit.interceptor';

/**
 * Staff access to call recordings. Audio is streamed from Twilio through the
 * backend; the browser never receives a Twilio media URL or credentials.
 */
@Controller('recordings')
@RequirePermissions('recordings:read')
export class RecordingsController {
  constructor(private readonly recordings: RecordingsService) {}

  @Get()
  @Audit({ action: 'recording.list', resourceType: 'recording' })
  async list(@Query('limit') limit?: string) {
    return { items: await this.recordings.list(limit ? Number(limit) : 100, scopedDomainId()) };
  }

  @Get(':recordingId/audio')
  async play(@Param('recordingId', ParseUUIDPipe) recordingId: string, @Res() response: Response) {
    await this.stream(recordingId, 'play', response);
  }

  @Get(':recordingId/download')
  @RequirePermissions('recordings:download')
  async download(@Param('recordingId', ParseUUIDPipe) recordingId: string, @Res() response: Response) {
    await this.stream(recordingId, 'download', response);
  }

  @Delete(':recordingId')
  @RequirePermissions('recordings:delete')
  @HttpCode(204)
  async remove(@Param('recordingId', ParseUUIDPipe) recordingId: string, @CurrentUser() user: Principal) {
    assertInScope(await this.recordings.domainOf(recordingId), 'Recording');
    await this.recordings.delete(recordingId, user.email);
  }

  private async stream(recordingId: string, purpose: 'play' | 'download', response: Response): Promise<void> {
    assertInScope(await this.recordings.domainOf(recordingId), 'Recording');
    const media = await this.recordings.media(recordingId, purpose);
    response.setHeader('Content-Type', media.contentType);
    response.setHeader('Cache-Control', 'no-store, private');
    response.setHeader(
      'Content-Disposition',
      purpose === 'download' ? `attachment; filename="call-recording-${recordingId}.mp3"` : 'inline',
    );
    if (!media.body) {
      response.end();
      return;
    }
    Readable.fromWeb(media.body as any).pipe(response);
  }
}
