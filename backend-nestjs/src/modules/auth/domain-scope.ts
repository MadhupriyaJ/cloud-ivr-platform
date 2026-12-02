import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { currentContext } from '../../common/request-context';

/**
 * Which domain's data the running staff request may see.
 *
 * AuthGuard puts the signed-in user's domain on the request context, so a
 * service filters its queries with `scopedDomainId()` without every
 * controller passing the user down:
 *
 *   - null: every domain. The super admin, and work that is not a staff
 *     request at all (phone calls, reminder sweeps, retention jobs).
 *   - a DomainId: only that domain. Every other staff user.
 *
 * A non-super-admin without a domain is a misconfigured account: it gets
 * NO_DOMAIN, which matches nothing, so it sees nothing rather than everything.
 */

export const NO_DOMAIN = '00000000-0000-0000-0000-000000000000';

export function scopedDomainId(): string | null {
  const context = currentContext();
  if (!context?.userId) return null;
  if (context.role === 'super_admin') return null;
  return context.domainId || NO_DOMAIN;
}

/** True when the running request may see a row of `domainId`. */
export function inScope(domainId: string | null | undefined): boolean {
  const scope = scopedDomainId();
  if (scope === null) return true;
  return Boolean(domainId) && String(domainId).toLowerCase() === scope.toLowerCase();
}

/** 404 (not 403) outside the user's domain: another domain's rows do not exist for them. */
export function assertInScope(domainId: string | null | undefined, what = 'Record'): void {
  if (!inScope(domainId)) throw new NotFoundException(`${what} not found.`);
}

/**
 * For routes under `domains/:domainId/...` (intents, rules, prompts, tools):
 * the domain in the URL must be the user's own. Runs after AuthGuard, which
 * put the user's domain on the request context.
 */
@Injectable()
export class DomainParamGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const domainId = context.switchToHttp().getRequest()?.params?.domainId;
    assertInScope(domainId, 'Domain');
    return true;
  }
}
