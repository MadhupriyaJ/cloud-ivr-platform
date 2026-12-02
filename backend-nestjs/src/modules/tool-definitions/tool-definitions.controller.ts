import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { DomainParamGuard } from '../auth/domain-scope';
import { ToolDefinitionsService } from './tool-definitions.service';
import { CreateToolDefinitionDto } from './dto/create-tool-definition.dto';
import { UpdateToolDefinitionDto } from './dto/update-tool-definition.dto';
import { RequirePermissions } from '../auth/auth.decorators';

@Controller('domains/:domainId/tools')
@UseGuards(DomainParamGuard)
@RequirePermissions('ivr_config:read')
export class ToolDefinitionsController {
  constructor(private readonly service: ToolDefinitionsService) {}

  @Get()
  async list(@Param('domainId') domainId: string) {
    return {
      items: await this.service.listByDomain(domainId),
    };
  }

  @RequirePermissions('ivr_config:write')
  @Post()
  async create(@Param('domainId') domainId: string, @Body() payload: CreateToolDefinitionDto) {
    return this.service.create(domainId, payload);
  }

  @RequirePermissions('ivr_config:write')
  @Patch(':toolId')
  async update(
    @Param('domainId') domainId: string,
    @Param('toolId') toolId: string,
    @Body() payload: UpdateToolDefinitionDto,
  ) {
    return this.service.update(domainId, toolId, payload);
  }

  @RequirePermissions('ivr_config:delete')
  @Delete(':toolId')
  async remove(@Param('domainId') domainId: string, @Param('toolId') toolId: string) {
    await this.service.remove(domainId, toolId);
    return { success: true };
  }
}
