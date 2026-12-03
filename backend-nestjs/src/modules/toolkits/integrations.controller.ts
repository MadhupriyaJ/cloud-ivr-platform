import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { CurrentUser, Principal, RequirePermissions } from '../auth/auth.decorators';
import { IntegrationsService, SaveIntegrationDto } from '../integrations/integrations.service';
import { HmsAdapters } from '../hospital/hms/hms-adapters';
import { CbsAdapters } from '../banking/cbs/cbs-adapters';

/**
 * Each domain's connection to its client's own system (Integrations page):
 * a hospital's HMS, a bank's core banking system. Super admin only: these
 * settings decide where patient and customer data comes from.
 */
@Controller('integrations')
@RequirePermissions('integrations:manage')
export class IntegrationsController {
  constructor(
    private readonly integrations: IntegrationsService,
    private readonly hms: HmsAdapters,
    private readonly cbs: CbsAdapters,
  ) {}

  @Get()
  async list() {
    return { items: await this.integrations.list() };
  }

  @Get(':domainId')
  async get(@Param('domainId', ParseUUIDPipe) domainId: string) {
    return this.integrations.get(domainId);
  }

  @Put(':domainId')
  async save(@Param('domainId', ParseUUIDPipe) domainId: string, @Body() body: SaveIntegrationDto, @CurrentUser() user: Principal) {
    return this.integrations.save(domainId, body, user.email);
  }

  /** Back to the deployment default (.env, else built-in data). */
  @Delete(':domainId')
  @HttpCode(204)
  async reset(@Param('domainId', ParseUUIDPipe) domainId: string) {
    await this.integrations.remove(domainId);
  }

  /** Calls the domain's system with its saved settings. */
  @Post(':domainId/test')
  async test(@Param('domainId', ParseUUIDPipe) domainId: string) {
    const summary = await this.integrations.get(domainId);
    if (summary.industry === 'healthcare') return (await this.hms.forDomain(domainId)).health();
    if (summary.industry === 'banking') return (await this.cbs.forDomain(domainId)).health();
    throw new BadRequestException('This domain has no client system to connect to.');
  }
}
