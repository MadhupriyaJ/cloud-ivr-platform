import { Body, Controller, ForbiddenException, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { AgentsService } from './agents.service';
import { CreateAgentDto } from './dto/create-agent.dto';
import { UpdateAgentAvailabilityDto, UpdateAgentDto } from './dto/update-agent.dto';
import { CacheService } from '../../common/cache.service';
import { EscalationEventsService } from '../escalations/escalation-events.service';
import { CurrentUser, Principal, RequirePermissions } from '../auth/auth.decorators';
import { assertInScope, scopedDomainId } from '../auth/domain-scope';

@Controller('agents')
@RequirePermissions('agents:read')
export class AgentsController {
  constructor(
    private readonly service: AgentsService,
    private readonly cache: CacheService,
    private readonly events: EscalationEventsService,
  ) {}

  @Get()
  async list() {
    const scope = scopedDomainId();
    return this.cache.getOrSet(
      `agents:list:${scope ?? 'all'}`,
      async () => ({ items: await this.service.list(scope) }),
      15_000,
    );
  }

  @Get('available')
  async listAvailable(@Query('skillGroup') skillGroup?: string) {
    const scope = scopedDomainId();
    const items = await this.service.listAvailable(skillGroup, scope);
    // A domain user sees their own domain's agents, not the shared pool's people.
    return { items: scope ? items.filter((agent) => agent.domainId) : items };
  }

  @RequirePermissions('agents:write')
  @Post()
  async create(@Body() payload: CreateAgentDto) {
    // A domain admin's agents always belong to their domain; only the super admin picks one (or none: shared pool).
    const scope = scopedDomainId();
    const agent = await this.service.create({ ...payload, domainId: scope ?? payload.domainId });
    this.cache.invalidatePrefix('agents:list');
    return agent;
  }

  @RequirePermissions('agents:write')
  @Patch(':agentId')
  async update(@Param('agentId') agentId: string, @Body() payload: UpdateAgentDto) {
    assertInScope((await this.service.getById(agentId)).domainId, 'Agent');
    const agent = await this.service.update(agentId, payload);
    this.cache.invalidatePrefix('agents:list');
    return agent;
  }

  /**
   * Presence toggle used by the escalation console. Going `available` makes the
   * agent eligible for queued escalations, which the escalations service drains
   * on the next dispatch pass.
   */
  @RequirePermissions('agents:presence')
  @Patch(':agentId/availability')
  async setAvailability(
    @Param('agentId') agentId: string,
    @Body() payload: UpdateAgentAvailabilityDto,
    @CurrentUser() principal: Principal,
  ) {
    // Agents set their own presence; supervisors and admins (agents:write) set anyone's.
    const ownAgent = principal.agentId && principal.agentId.toLowerCase() === agentId.toLowerCase();
    if (!ownAgent && !principal.permissions.includes('agents:write')) {
      throw new ForbiddenException('You can only change your own availability.');
    }
    if (!ownAgent) assertInScope((await this.service.getById(agentId)).domainId, 'Agent');
    const agent = await this.service.setAvailability(agentId, payload.availabilityStatus);
    this.cache.invalidatePrefix('agents:list');
    this.events.publish({
      type: 'agent.presence',
      agent: {
        agentId: agent.agentId,
        name: agent.name,
        availabilityStatus: agent.availabilityStatus,
        domainId: agent.domainId,
      },
    });
    return agent;
  }
}
