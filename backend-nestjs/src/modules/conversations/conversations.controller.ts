import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { ConversationsService } from './conversations.service';
import { CreateConversationDto } from './dto/create-conversation.dto';
import { CreateConversationMessageDto } from './dto/create-conversation-message.dto';
import { CacheService } from '../../common/cache.service';
import { RequirePermissions } from '../auth/auth.decorators';
import { Audit } from '../audit/audit.interceptor';
import { assertInScope, scopedDomainId } from '../auth/domain-scope';

@Controller('conversations')
@RequirePermissions('conversations:read')
export class ConversationsController {
  constructor(
    private readonly service: ConversationsService,
    private readonly cache: CacheService,
  ) {}

  @Audit({ action: 'transcript.list', resourceType: 'conversation' })
  @Get()
  async list() {
    // Cached per domain: a hospital user never gets the bank's list from the cache.
    const scope = scopedDomainId();
    return this.cache.getOrSet(`conversations:list:${scope ?? 'all'}`, async () => ({
      items: await this.service.list(scope),
    }), 15_000); // 15s cache for conversations (more dynamic)
  }

  @RequirePermissions('conversations:write')
  @Post()
  async create(@Body() payload: CreateConversationDto) {
    assertInScope(payload.domainId, 'Domain');
    this.cache.invalidatePrefix('conversations:list');
    return this.service.create(payload);
  }

  @Audit({ action: 'transcript.view', resourceType: 'conversation', idFrom: { param: 'conversationId' } })
  @Get(':conversationId/messages')
  async listMessages(@Param('conversationId') conversationId: string) {
    assertInScope((await this.service.findById(conversationId)).domainId, 'Conversation');
    return this.cache.getOrSet(`conversations:${conversationId}:messages`, async () => ({
      items: await this.service.listMessages(conversationId),
    }), 10_000); // 10s cache for messages
  }

  @RequirePermissions('conversations:write')
  @Post('messages')
  async addMessage(@Body() payload: CreateConversationMessageDto) {
    assertInScope((await this.service.findById(payload.conversationId)).domainId, 'Conversation');
    this.cache.invalidatePrefix('conversations:');
    return this.service.addMessage(payload);
  }
}
