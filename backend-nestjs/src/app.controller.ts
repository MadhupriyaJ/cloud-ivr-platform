import { Controller, Get, Post } from '@nestjs/common';
import { CacheService } from './common/cache.service';
import { Public, RequirePermissions } from './modules/auth/auth.decorators';

@Controller()
export class AppController {
  constructor(private readonly cache: CacheService) {}

  @Public()
  @Get('health')
  health() {
    return {
      status: 'ok',
      service: 'generic-ivr-platform-backend',
    };
  }

  @RequirePermissions('system:manage')
  @Get('cache/stats')
  cacheStats() {
    return this.cache.getStats();
  }

  @RequirePermissions('system:manage')
  @Post('cache/clear')
  cacheClear() {
    this.cache.clear();
    return { success: true, message: 'All caches cleared' };
  }
}
