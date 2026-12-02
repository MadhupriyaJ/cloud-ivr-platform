import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Permission } from './permissions';

export const IS_PUBLIC_KEY = 'auth:public';
export const PERMISSIONS_KEY = 'auth:permissions';

/**
 * No staff token needed. Only for health checks, the auth endpoints
 * themselves, and provider callbacks that carry their own proof (Twilio
 * signature, signed link token).
 */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

/** The caller's role must hold every listed permission. Method metadata overrides the class's. */
export const RequirePermissions = (...permissions: Permission[]) => SetMetadata(PERMISSIONS_KEY, permissions);

/** The authenticated staff member, as attached by AuthGuard. */
export type Principal = {
  userId: string;
  name: string;
  email: string;
  role: string;
  permissions: Permission[];
  sessionId: string;
  agentId: string | null;
  /** The one domain this user works in; null only for the super admin (all domains). */
  domainId: string | null;
  /** Industry of that domain ('healthcare', 'banking'); null for the super admin. */
  industry: string | null;
};

export const CurrentUser = createParamDecorator((_: unknown, context: ExecutionContext): Principal | undefined => {
  return context.switchToHttp().getRequest().user;
});
