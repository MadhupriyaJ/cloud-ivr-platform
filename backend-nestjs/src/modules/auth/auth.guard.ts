import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY, PERMISSIONS_KEY, Principal } from './auth.decorators';
import { AuthService } from './auth.service';
import { Permission } from './permissions';
import { AuditService } from '../audit/audit.service';
import { setContextUser } from '../../common/request-context';

/**
 * Global guard: every HTTP route needs a valid staff access token unless it
 * is marked @Public(), and the user's role must hold the route's
 * @RequirePermissions. A route that declares no permissions is open to
 * super admins only, so a newly added endpoint is closed until someone
 * decides who may use it.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly logger = new Logger(AuthGuard.name);
  private readonly warnedUndeclared = new Set<string>();

  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) return true;

    const request = context.switchToHttp().getRequest();
    const route = `${request.method} ${request.route?.path ?? request.path}`;
    const token = bearerToken(request.headers?.authorization);
    const { principal, reason } = await this.auth.authenticate(token);

    if (!principal) {
      this.audit.record({
        action: 'api.unauthenticated',
        resourceType: 'route',
        resourceId: route,
        outcome: 'denied',
        category: 'security',
        actor: { type: 'anonymous' },
        metadata: { reason: token ? reason : 'no_token' },
      });
      throw new UnauthorizedException(reason === 'expired' ? 'Access token expired.' : 'Authentication required.');
    }

    request.user = principal;
    // Services read the user's domain from here (domain-scope.ts) to filter every query.
    setContextUser(principal.userId, principal.role, principal.domainId);

    const required = this.reflector.getAllAndOverride<Permission[] | undefined>(PERMISSIONS_KEY, targets);
    if (!required) {
      if (!this.warnedUndeclared.has(route)) {
        this.warnedUndeclared.add(route);
        this.logger.warn(`Route ${route} declares no permissions; only super admins may call it.`);
      }
      if (principal.role === 'super_admin') return true;
      this.deny(principal, route, []);
    }

    // principal.permissions already reflects the user's domain industry (permissionsFor).
    if (!required!.every((permission) => principal.permissions.includes(permission))) this.deny(principal, route, required!);
    return true;
  }

  private deny(principal: Principal, route: string, required: Permission[]): never {
    this.audit.record({
      action: 'api.forbidden',
      resourceType: 'route',
      resourceId: route,
      outcome: 'denied',
      category: 'security',
      actor: { type: 'user', id: principal.userId, role: principal.role },
      metadata: { required },
    });
    throw new ForbiddenException('You do not have permission for this action.');
  }
}

export function bearerToken(header: unknown): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  const match = /^Bearer\s+(\S+)$/i.exec(String(value || ''));
  return match?.[1];
}
