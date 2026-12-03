import { VerificationModule } from '../verification/verification.module';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BankingController } from './banking.controller';
import { BankingToolsService } from './banking-tools.service';
import { CbsAdapters } from './cbs/cbs-adapters';
import { DomainEntity } from '../domains/domain.entity';
import { MOCK_BANK_ENTITIES } from './cbs/mock-bank.entities';

/**
 * Banking IVR: voice tools (BankingToolsService), the staff workspace API
 * (BankingController) and each bank domain's core banking system
 * (CbsAdapters: own connection, CBS_PROVIDER in .env, or the mock bank;
 * docs/CBS_INTEGRATION.md).
 */
@Module({
  imports: [VerificationModule, TypeOrmModule.forFeature([...MOCK_BANK_ENTITIES, DomainEntity])],
  controllers: [BankingController],
  // CbsAdapters gives every bank domain its own CBS (own connection, .env default, or the mock).
  providers: [BankingToolsService, CbsAdapters],
  exports: [BankingToolsService, CbsAdapters],
})
export class BankingModule {}
