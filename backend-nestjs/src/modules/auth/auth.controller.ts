import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthService, ClientMeta, SessionTokens, sameId } from './auth.service';
import { CurrentUser, Principal, Public, RequirePermissions } from './auth.decorators';
import { ChangePasswordDto, ForgotPasswordDto, LoginDto, ResetPasswordDto, WsTicketDto } from './dto/auth.dto';
import { isProduction } from './auth-crypto';
import { clientIp } from '../../common/request-context';
import { ROLE_CODES, ROLE_LABELS, ROLE_SCOPE, permissionsFor, roleFitsDomain } from './permissions';

export const REFRESH_COOKIE = 'ivr_rt';
const REFRESH_COOKIE_PATH = '/api/auth';
/** Custom header on cookie-authenticated calls: a cross-site form cannot set it. */
export const CSRF_HEADER = 'x-requested-with';
const CSRF_VALUE = 'ivr-admin';

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(@Body() body: LoginDto, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const session = await this.auth.login(body.email, body.password, meta(request));
    return this.respondWithSession(session, request, response);
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  async refresh(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    assertCsrfHeader(request);
    try {
      const session = await this.auth.refresh(readCookie(request, REFRESH_COOKIE), meta(request));
      return this.respondWithSession(session, request, response);
    } catch (error) {
      clearRefreshCookie(request, response);
      throw error;
    }
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  async logout(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    assertCsrfHeader(request);
    await this.auth.logout(readCookie(request, REFRESH_COOKIE));
    clearRefreshCookie(request, response);
  }

  /** Any signed-in role. */
  @RequirePermissions()
  @Get('me')
  async me(@CurrentUser() principal: Principal) {
    return { user: await this.auth.me(principal) };
  }

  @RequirePermissions()
  @Post('password/change')
  @HttpCode(204)
  async changePassword(@CurrentUser() principal: Principal, @Body() body: ChangePasswordDto) {
    await this.auth.changePassword(principal, body.currentPassword, body.newPassword);
  }

  @Public()
  @Post('password/forgot')
  @HttpCode(202)
  async forgotPassword(@Body() body: ForgotPasswordDto, @Req() request: Request) {
    await this.auth.requestPasswordReset(body.email, appBaseUrl(request), meta(request));
    return { message: 'If the account exists, a reset link has been sent.' };
  }

  @Public()
  @Post('password/reset')
  @HttpCode(204)
  async resetPassword(@Body() body: ResetPasswordDto) {
    await this.auth.resetPassword(body.token, body.password);
  }

  /** Short-lived single-use ticket for opening a websocket (see AuthService.issueWsTicket). */
  @RequirePermissions()
  @Post('ws-ticket')
  @HttpCode(200)
  wsTicket(@CurrentUser() principal: Principal, @Body() body: WsTicketDto) {
    return this.auth.issueWsTicket(principal, body.purpose);
  }

  @RequirePermissions()
  @Get('sessions')
  async sessions(@CurrentUser() principal: Principal) {
    const items = await this.auth.listSessions(principal.userId);
    return { items: items.map((item) => ({ ...item, current: sameId(item.sessionId, principal.sessionId) })) };
  }

  @RequirePermissions()
  @Delete('sessions/:sessionId')
  @HttpCode(204)
  async revokeSession(@CurrentUser() principal: Principal, @Param('sessionId') sessionId: string) {
    await this.auth.revokeSession(principal.userId, sessionId, 'revoked_by_user');
  }

  @RequirePermissions('users:read')
  @Get('roles')
  roles(@CurrentUser() principal: Principal) {
    // A domain admin only sees the roles that exist in their own domain's industry.
    const codes = principal.role === 'super_admin' ? ROLE_CODES : ROLE_CODES.filter((code) => roleFitsDomain(code, principal.industry));
    return {
      items: codes.map((code) => ({
        code,
        label: ROLE_LABELS[code],
        scope: ROLE_SCOPE[code],
        permissions: permissionsFor(code, ROLE_SCOPE[code] === 'platform' || ROLE_SCOPE[code] === 'any' ? principal.industry : ROLE_SCOPE[code]),
      })),
    };
  }

  private respondWithSession(session: SessionTokens, request: Request, response: Response) {
    response.cookie(REFRESH_COOKIE, session.refreshToken, {
      httpOnly: true,
      secure: isSecureRequest(request),
      sameSite: 'strict',
      path: REFRESH_COOKIE_PATH,
      expires: new Date(session.refreshTokenExpiresAt),
    });
    response.setHeader('Cache-Control', 'no-store');
    return {
      accessToken: session.accessToken,
      accessTokenExpiresAt: session.accessTokenExpiresAt,
      user: session.user,
    };
  }
}

function meta(request: Request): ClientMeta {
  return { ip: clientIp(request as any), userAgent: String(request.headers['user-agent'] || '') };
}

function isSecureRequest(request: Request): boolean {
  if (isProduction()) return true;
  const forwarded = String(request.headers['x-forwarded-proto'] || '').split(',')[0];
  return (forwarded || request.protocol) === 'https';
}

function clearRefreshCookie(request: Request, response: Response): void {
  response.clearCookie(REFRESH_COOKIE, {
    httpOnly: true,
    secure: isSecureRequest(request),
    sameSite: 'strict',
    path: REFRESH_COOKIE_PATH,
  });
}

function assertCsrfHeader(request: Request): void {
  if (String(request.headers[CSRF_HEADER] || '') !== CSRF_VALUE) {
    throw new ForbiddenException('Missing request header.');
  }
}

export function readCookie(request: { headers: Record<string, any> }, name: string): string | undefined {
  const header = String(request.headers?.cookie || '');
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Base URL of the admin app for reset links. Taken from configuration, not
 * the Host header, so a forged Host cannot point a reset link elsewhere.
 */
export function appBaseUrl(request: Request): string {
  const configured = (process.env.PUBLIC_APP_URL || process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  if (isProduction()) throw new ForbiddenException('PUBLIC_APP_URL is not configured.');
  return `${request.protocol}://${request.get('host')}`;
}
