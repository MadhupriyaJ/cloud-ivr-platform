import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PasswordResetTokenEntity, RefreshTokenEntity, RoleEntity, UserEntity } from './auth.entities';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { NotificationsModule } from '../notifications/notifications.module';
import { RateLimiterService } from '../../common/rate-limiter';
import { DomainEntity } from '../domains/domain.entity';

/**
 * Staff authentication. Global so websocket handlers and other modules can
 * resolve tickets; registers AuthGuard for every HTTP route.
 */
@Global()
@Module({
  imports: [
    TypeOrmModule.forFeature([UserEntity, RoleEntity, RefreshTokenEntity, PasswordResetTokenEntity, DomainEntity]),
    NotificationsModule,
  ],
  controllers: [AuthController, UsersController],
  providers: [AuthService, UsersService, RateLimiterService, { provide: APP_GUARD, useClass: AuthGuard }],
  exports: [AuthService, RateLimiterService],
})
export class AuthModule {}
