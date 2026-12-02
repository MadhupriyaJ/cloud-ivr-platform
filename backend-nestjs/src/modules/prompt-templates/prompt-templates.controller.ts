import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { DomainParamGuard } from '../auth/domain-scope';
import { PromptTemplatesService } from './prompt-templates.service';
import { CreatePromptTemplateDto } from './dto/create-prompt-template.dto';
import { UpdatePromptTemplateDto } from './dto/update-prompt-template.dto';
import { RequirePermissions } from '../auth/auth.decorators';

@Controller('domains/:domainId/prompts')
@UseGuards(DomainParamGuard)
@RequirePermissions('ivr_config:read')
export class PromptTemplatesController {
  constructor(private readonly service: PromptTemplatesService) {}

  @Get()
  async list(@Param('domainId') domainId: string) {
    return {
      items: await this.service.listByDomain(domainId),
    };
  }

  @RequirePermissions('ivr_config:write')
  @Post()
  async create(@Param('domainId') domainId: string, @Body() payload: CreatePromptTemplateDto) {
    return this.service.create(domainId, payload);
  }

  @RequirePermissions('ivr_config:write')
  @Patch(':promptTemplateId')
  async update(
    @Param('domainId') domainId: string,
    @Param('promptTemplateId') promptTemplateId: string,
    @Body() payload: UpdatePromptTemplateDto,
  ) {
    return this.service.update(domainId, promptTemplateId, payload);
  }

  @RequirePermissions('ivr_config:delete')
  @Delete(':promptTemplateId')
  async remove(@Param('domainId') domainId: string, @Param('promptTemplateId') promptTemplateId: string) {
    await this.service.remove(domainId, promptTemplateId);
    return { success: true };
  }
}
