import { join } from 'path';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ServeStaticModule } from '@nestjs/serve-static';
import { AppController } from './app.controller';
import { databaseConfig } from './config/database.config';
import { azureConfig } from './config/azure.config';
import { AgentsModule } from './modules/agents/agents.module';
import { ConversationsModule } from './modules/conversations/conversations.module';
import { DomainModule } from './modules/domains/domain.module';
import { DomainIntentsModule } from './modules/domain-intents/domain-intents.module';
import { DomainRulesModule } from './modules/domain-rules/domain-rules.module';
import { EscalationsModule } from './modules/escalations/escalations.module';
import { EscalationEventsModule } from './modules/escalations/escalation-events.module';
import { TelephonyModule } from './modules/telephony/telephony.module';
import { PromptTemplatesModule } from './modules/prompt-templates/prompt-templates.module';
import { RealtimeModule } from './modules/realtime/realtime.module';
import { SpeechModule } from './modules/speech/speech.module';
import { ToolDefinitionsModule } from './modules/tool-definitions/tool-definitions.module';
import { HospitalModule } from './modules/hospital/hospital.module';
import { ToolkitsModule } from './modules/toolkits/toolkits.module';
import { IntegrationsModule } from './modules/integrations/integrations.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { IvrEngineModule } from './modules/ivr-engine/ivr-engine.module';
import { AppCacheModule } from './common/cache.module';
import { AuditModule } from './modules/audit/audit.module';
import { AuthModule } from './modules/auth/auth.module';
import { DataProtectionModule } from './modules/data-protection/data-protection.module';
import { RedisModule } from './common/redis.service';
import { TelemetryModule } from './common/telemetry';
import { HealthController, MetricsController } from './common/health.controller';
import { ClusterModule } from './modules/cluster/cluster.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env'],
      load: [databaseConfig, azureConfig],
    }),
    TypeOrmModule.forRootAsync(databaseConfig.asTypeOrmFactory()),
    ServeStaticModule.forRoot({
      rootPath: join(__dirname, '..', 'public'),
      exclude: ['/api{*path}', '/ws{*path}', '/health'],
    }),
    AppCacheModule,
    RedisModule,
    TelemetryModule,
    AuditModule,
    AuthModule,
    DataProtectionModule,
    EscalationEventsModule,
    AgentsModule,
    ConversationsModule,
    DomainModule,
    DomainIntentsModule,
    DomainRulesModule,
    EscalationsModule,
    PromptTemplatesModule,
    RealtimeModule,
    SpeechModule,
    ToolDefinitionsModule,
    HospitalModule,
    // Voice tools per industry (hospital, banking) incl. the banking module and its staff API.
    ToolkitsModule,
    // Per-domain connections to clients' own systems (HMS, core banking).
    IntegrationsModule,
    AnalyticsModule,
    IvrEngineModule,
    TelephonyModule,
    ClusterModule,
  ],
  controllers: [AppController, HealthController, MetricsController],
})
export class AppModule {}
