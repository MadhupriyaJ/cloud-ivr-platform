import { Body, Controller, ForbiddenException, Get, Param, Post, Query } from '@nestjs/common';
import { EscalationsService } from './escalations.service';
import { CreateEscalationDto } from './dto/create-escalation.dto';
import {
  AcceptEscalationDto,
  AssignEscalationDto,
  CloseEscalationDto,
  RequeueEscalationDto,
} from './dto/escalation-action.dto';
import type { EscalationStatus } from './escalation.entity';
import { CurrentUser, Principal, RequirePermissions } from '../auth/auth.decorators';
import { roleHasPermissions } from '../auth/permissions';
import { Audit } from '../audit/audit.interceptor';

@Controller('escalations')
@RequirePermissions('escalations:read')
export class EscalationsController {
  constructor(private readonly service: EscalationsService) {}

  /** `status=open` (default view for the console), a concrete status, or `all`. */
  @Get()
  async list(
    @Query('status') status?: EscalationStatus | 'open' | 'all',
    @Query('agentId') agentId?: string,
    @Query('conversationId') conversationId?: string,
    @Query('limit') limit?: string,
  ) {
    return {
      items: await this.service.list({
        status,
        agentId,
        conversationId,
        limit: limit ? Number(limit) : undefined,
      }),
    };
  }

  @Get('stats')
  async stats() {
    return this.service.stats();
  }

  @Audit({ action: 'escalation.view', resourceType: 'escalation', idFrom: { param: 'escalationId' } })
  @Get(':escalationId')
  async getOne(@Param('escalationId') escalationId: string) {
    return this.service.getById(escalationId);
  }

  @RequirePermissions('escalations:write')
  @Post()
  async create(@Body() payload: CreateEscalationDto) {
    return this.service.create(payload);
  }

  @RequirePermissions('escalations:manage')
  @Audit({ action: 'escalation.assign', resourceType: 'escalation', idFrom: { param: 'escalationId' } })
  @Post(':escalationId/assign')
  async assign(
    @Param('escalationId') escalationId: string,
    @Body() payload: AssignEscalationDto,
  ) {
    return this.service.assign(escalationId, payload.agentId);
  }

  @RequirePermissions('escalations:write')
  @Audit({ action: 'escalation.accept', resourceType: 'escalation', idFrom: { param: 'escalationId' } })
  @Post(':escalationId/accept')
  async accept(
    @Param('escalationId') escalationId: string,
    @Body() payload: AcceptEscalationDto,
    @CurrentUser() principal: Principal,
  ) {
    // An agent accepts as themselves; only supervisors (escalations:manage) accept on someone's behalf.
    let agentId = payload.agentId;
    if (!roleHasPermissions(principal.role, ['escalations:manage'])) {
      if (!principal.agentId) throw new ForbiddenException('Your account is not linked to an agent.');
      if (agentId && agentId.toLowerCase() !== principal.agentId.toLowerCase()) {
        throw new ForbiddenException('You can only accept escalations as yourself.');
      }
      agentId = principal.agentId;
    }
    return this.service.accept(escalationId, agentId);
  }

  @RequirePermissions('escalations:write')
  @Audit({ action: 'escalation.close', resourceType: 'escalation', idFrom: { param: 'escalationId' } })
  @Post(':escalationId/close')
  async close(@Param('escalationId') escalationId: string, @Body() payload: CloseEscalationDto) {
    return this.service.close(escalationId, payload);
  }

  @RequirePermissions('escalations:write')
  @Post(':escalationId/requeue')
  async requeue(
    @Param('escalationId') escalationId: string,
    @Body() payload: RequeueEscalationDto,
  ) {
    return this.service.requeue(escalationId, payload.reason);
  }

  /** Manually drain the queue (also runs automatically on agent presence changes). */
  @RequirePermissions('escalations:manage')
  @Post('dispatch')
  async dispatch() {
    return { dispatched: await this.service.dispatchQueued() };
  }
}
