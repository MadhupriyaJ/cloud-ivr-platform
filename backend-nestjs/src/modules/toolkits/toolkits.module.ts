import { Module } from '@nestjs/common';
import { HospitalModule } from '../hospital/hospital.module';
import { BankingModule } from '../banking/banking.module';
import { DomainToolkitRegistry } from './domain-toolkit.registry';
import { IntegrationsController } from './integrations.controller';

/** Voice-assistant toolkits of every industry, behind one registry, and each domain's connection settings. */
@Module({
  imports: [HospitalModule, BankingModule],
  controllers: [IntegrationsController],
  providers: [DomainToolkitRegistry],
  exports: [DomainToolkitRegistry],
})
export class ToolkitsModule {}
