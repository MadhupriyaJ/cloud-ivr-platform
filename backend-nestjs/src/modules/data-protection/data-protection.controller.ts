import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { IsInt, IsOptional, IsString, Length, Max, Min, ValidateIf } from 'class-validator';
import { Type } from 'class-transformer';
import { DataProtectionService } from './data-protection.service';
import { AuditService, AuditCategory, AuditOutcome } from '../audit/audit.service';
import { CurrentUser, Principal, RequirePermissions } from '../auth/auth.decorators';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { UserEntity } from '../auth/auth.entities';
import { scopedDomainId } from '../auth/domain-scope';

class UpdateRetentionDto {
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  @Max(36500)
  retentionDays!: number | null;
}

class ErasureRequestDto {
  @IsString()
  @Length(3, 200)
  reason!: string;
}

class EraseDto {
  @IsString()
  @Length(3, 40)
  confirmPatientCode!: string;
}

class AuditQueryDto {
  @IsOptional() @IsString() from?: string;
  @IsOptional() @IsString() to?: string;
  @IsOptional() @IsString() actorId?: string;
  @IsOptional() @IsString() action?: string;
  @IsOptional() @IsString() resourceType?: string;
  @IsOptional() @IsString() resourceId?: string;
  @IsOptional() @IsString() outcome?: string;
  @IsOptional() @IsString() category?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
}

@Controller('data-protection')
@RequirePermissions('data_protection:manage')
export class DataProtectionController {
  constructor(private readonly service: DataProtectionService) {}

  @Get('retention')
  async policies() {
    return { items: await this.service.listPolicies() };
  }

  @Put('retention/:dataType')
  async updatePolicy(@Param('dataType') dataType: string, @Body() body: UpdateRetentionDto, @CurrentUser() user: Principal) {
    return this.service.updatePolicy(dataType, body.retentionDays, user.email);
  }

  @Post('retention/run')
  async runNow() {
    return { results: await this.service.runRetention() };
  }

  /** Front desk records a patient's erasure request; an admin carries it out. */
  @Post('patients/:patientId/erasure-request')
  @RequirePermissions('patients:write')
  async requestErasure(@Param('patientId', ParseUUIDPipe) patientId: string, @Body() body: ErasureRequestDto) {
    return this.service.requestErasure(patientId, body.reason);
  }

  @Post('patients/:patientId/erase')
  async erase(@Param('patientId', ParseUUIDPipe) patientId: string, @Body() body: EraseDto) {
    return this.service.erasePatient(patientId, body.confirmPatientCode);
  }
}

@Controller('audit-logs')
@RequirePermissions('audit:read')
export class AuditLogsController {
  constructor(
    private readonly audit: AuditService,
    @InjectRepository(UserEntity) private readonly users: Repository<UserEntity>,
  ) {}

  @Get()
  async search(@Query() query: AuditQueryDto) {
    // A domain admin sees what their own domain's staff did; the super admin sees everything.
    const scope = scopedDomainId();
    const actorIds = scope ? (await this.users.find({ where: { domainId: scope } })).map((user) => user.userId) : undefined;
    const result = await this.audit.search({
      actorIds,
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
      actorId: query.actorId,
      action: query.action,
      resourceType: query.resourceType,
      resourceId: query.resourceId,
      outcome: query.outcome as AuditOutcome | undefined,
      category: query.category as AuditCategory | undefined,
      limit: query.limit,
      offset: query.offset,
    });
    // Reading the audit trail is itself audited.
    this.audit.record({
      action: 'audit.search',
      resourceType: 'audit_log',
      category: 'admin',
      metadata: { action: query.action, resourceType: query.resourceType, results: result.items.length },
    });
    return result;
  }
}
