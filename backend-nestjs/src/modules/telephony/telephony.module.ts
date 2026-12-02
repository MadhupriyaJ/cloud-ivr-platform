import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PhoneNumberEntity } from './phone-number.entity';
import { CallSessionEntity } from './call-session.entity';
import { TelephonyController } from './telephony.controller';
import { TelephonyService } from './telephony.service';
import { TelephonyBridgeService } from './telephony-bridge.service';
import { TwilioService } from './twilio.service';
import { AgentsModule } from '../agents/agents.module';
import { DomainModule } from '../domains/domain.module';
import { EscalationsModule } from '../escalations/escalations.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { HospitalModule } from '../hospital/hospital.module';
import { ToolkitsModule } from '../toolkits/toolkits.module';
import { DataProtectionModule } from '../data-protection/data-protection.module';
import { CallRecordingEntity, RecordingsService } from './recordings.service';
import { RecordingsController } from './recordings.controller';
import { NotificationsController } from './notifications.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([PhoneNumberEntity, CallSessionEntity, CallRecordingEntity]),
    DataProtectionModule,
    AgentsModule,
    DomainModule,
    EscalationsModule,
    RealtimeModule,
    HospitalModule,
    ToolkitsModule,
    NotificationsModule,
  ],
  controllers: [TelephonyController, RecordingsController, NotificationsController],
  providers: [TelephonyService, TelephonyBridgeService, TwilioService, RecordingsService],
  exports: [TelephonyService, TelephonyBridgeService, TwilioService],
})
export class TelephonyModule {}
