import { Module } from '@nestjs/common';
import { SmsService } from './sms.service';
import { MailService } from './mail.service';
import { WhatsAppService } from './whatsapp.service';

@Module({
  providers: [SmsService, MailService, WhatsAppService],
  exports: [SmsService, MailService, WhatsAppService],
})
export class NotificationsModule {}
