import { CanActivate, ExecutionContext, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { bearerToken } from '../auth/auth.guard';
import { roleHasPermissions } from '../auth/permissions';
import { isProduction } from '../auth/auth-crypto';

/**
 * The mock APIs stand in for external systems in the legacy flow engine,
 * which calls them over HTTP from this same process (seeded endpoints point
 * at /api/mock/...). They are:
 *  - off in production unless ENABLE_MOCK_APIS=true,
 *  - open to loopback requests that did not come through a proxy,
 *  - otherwise only for staff with flows:write.
 */
@Injectable()
export class MockAccessGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (isProduction() && (process.env.ENABLE_MOCK_APIS || '').trim().toLowerCase() !== 'true') {
      throw new NotFoundException();
    }
    const request = context.switchToHttp().getRequest();
    if (isDirectLoopback(request)) return true;

    const { principal } = await this.auth.authenticate(bearerToken(request.headers?.authorization));
    if (!principal || !roleHasPermissions(principal.role, ['flows:write'])) {
      throw new UnauthorizedException('Mock APIs are for the flow engine and administrators only.');
    }
    return true;
  }
}

export function isDirectLoopback(request: { headers: Record<string, any>; socket?: { remoteAddress?: string } }): boolean {
  if (request.headers['x-forwarded-for'] || request.headers['forwarded']) return false;
  const address = String(request.socket?.remoteAddress || '');
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}
