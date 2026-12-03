import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { PhoneOtpService } from './phone-otp.service';

/** Caller phone verification (one-time codes), shared by every industry's voice tools. */
@Module({
  imports: [NotificationsModule],
  providers: [PhoneOtpService],
  exports: [PhoneOtpService],
})
export class VerificationModule {}
