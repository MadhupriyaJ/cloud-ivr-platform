import { Module } from '@nestjs/common';
import { HospitalModule } from '../hospital/hospital.module';
import { BankingModule } from '../banking/banking.module';
import { DomainToolkitRegistry } from './domain-toolkit.registry';

/** Voice-assistant toolkits of every industry, behind one registry. */
@Module({
  imports: [HospitalModule, BankingModule],
  providers: [DomainToolkitRegistry],
  exports: [DomainToolkitRegistry],
})
export class ToolkitsModule {}
