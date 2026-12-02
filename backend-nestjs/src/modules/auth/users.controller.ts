import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { UsersService } from './users.service';
import { CurrentUser, Principal, RequirePermissions } from './auth.decorators';
import { CreateUserDto, UpdateUserDto } from './dto/auth.dto';
import { appBaseUrl } from './auth.controller';

@Controller('users')
@RequirePermissions('users:read')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  async list(@CurrentUser() actor: Principal) {
    return { items: await this.users.list(actor) };
  }

  @Post()
  @RequirePermissions('users:write')
  async create(@CurrentUser() actor: Principal, @Body() body: CreateUserDto, @Req() request: Request) {
    return this.users.create(actor, body, appBaseUrl(request));
  }

  @Patch(':userId')
  @RequirePermissions('users:write')
  async update(@CurrentUser() actor: Principal, @Param('userId', ParseUUIDPipe) userId: string, @Body() body: UpdateUserDto) {
    return { user: await this.users.update(actor, userId, body) };
  }

  @Post(':userId/unlock')
  @RequirePermissions('users:write')
  @HttpCode(204)
  async unlock(@CurrentUser() actor: Principal, @Param('userId', ParseUUIDPipe) userId: string) {
    await this.users.unlock(actor, userId);
  }

  /** One-time reset link for the admin to hand over (no email provider needed). */
  @Post(':userId/reset-link')
  @RequirePermissions('users:write')
  async resetLink(@CurrentUser() actor: Principal, @Param('userId', ParseUUIDPipe) userId: string, @Req() request: Request) {
    return this.users.resetLink(actor, userId, appBaseUrl(request));
  }

  @Post(':userId/revoke-sessions')
  @RequirePermissions('users:write')
  async revokeSessions(@CurrentUser() actor: Principal, @Param('userId', ParseUUIDPipe) userId: string) {
    return { revoked: await this.users.revokeSessions(actor, userId) };
  }
}
