import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DomainIntegrationEntity } from './domain-integration.entity';
import { IntegrationsService } from './integrations.service';
import { DomainEntity } from '../domains/domain.entity';

/** Per-domain connection settings, used by the hospital and banking adapter directories. */
@Global()
@Module({
  imports: [TypeOrmModule.forFeature([DomainIntegrationEntity, DomainEntity])],
  providers: [IntegrationsService],
  exports: [IntegrationsService],
})
export class IntegrationsModule {}
