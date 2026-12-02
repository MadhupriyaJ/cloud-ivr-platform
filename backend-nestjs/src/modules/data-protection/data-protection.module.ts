import { UserEntity } from '../auth/auth.entities';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataProtectionService, DataRetentionPolicyEntity } from './data-protection.service';
import { AuditLogsController, DataProtectionController } from './data-protection.controller';
import { PatientEntity } from '../hospital/patient.entity';

@Module({
  imports: [TypeOrmModule.forFeature([DataRetentionPolicyEntity, PatientEntity, UserEntity])],
  controllers: [DataProtectionController, AuditLogsController],
  providers: [DataProtectionService],
  exports: [DataProtectionService],
})
export class DataProtectionModule {}
