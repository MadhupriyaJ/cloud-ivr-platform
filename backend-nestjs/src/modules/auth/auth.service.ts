import { HttpException, HttpStatus, Injectable, Logger, Optional, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { Repository } from 'typeorm';
import { PasswordResetTokenEntity, RefreshTokenEntity, RoleEntity, UserEntity } from './auth.entities';
import {
  AccessTokenClaims,
  dummyPasswordHash,
  hashPassword,
  passwordProblems,
  randomToken,
  sha256Hex,
  signAccessToken,
  signValue,
  verifyAccessToken,
  verifyPassword,
  verifySignedValue,
} from './auth-crypto';
import { industryOf, permissionsFor, Permission } from './permissions';
import { DomainEntity } from '../domains/domain.entity';
import type { Principal } from './auth.decorators';
import { AuditService } from '../audit/audit.service';
import { RateLimiterService } from '../../common/rate-limiter';
import { MailService } from '../notifications/mail.service';

export type ClientMeta = { ip?: string; userAgent?: string };

export type SessionTokens = {
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken: string;
  refreshTokenExpiresAt: number;
  user: PublicUser;
};

export type PublicUser = {
  id: string;
  name: string;
  email: string;
  role: string;
  permissions: Permission[];
  agentId: string | null;
  mustChangePassword: boolean;
  /** The user's domain; null for the super admin, who works across every domain. */
  domain: UserDomain | null;
};

/** The domain a staff user belongs to, as the UI needs it. */
export type UserDomain = { domainId: string; domainCode: string; displayName: string; organizationName: string; industry: string | null };

/** Lockout and limits; overridable for tests and per deployment. */
export function authPolicy() {
  const number = (name: string, fallback: number) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    maxFailedLogins: number('AUTH_MAX_FAILED_LOGINS', 5),
    lockoutMinutes: number('AUTH_LOCKOUT_MINUTES', 15),
    refreshTokenDays: number('AUTH_REFRESH_TOKEN_DAYS', 7),
    resetTokenMinutes: number('AUTH_RESET_TOKEN_MINUTES', 30),
    loginLimitPerIp: number('AUTH_LOGIN_LIMIT_PER_IP', 20),
    loginLimitPerEmail: number('AUTH_LOGIN_LIMIT_PER_EMAIL', 10),
    loginWindowMinutes: number('AUTH_LOGIN_WINDOW_MINUTES', 15),
  };
}

const PRINCIPAL_CACHE_MS = 30_000;
const WS_TICKET_SECONDS = 60;
const REFRESH_RACE_GRACE_MS = 10_000;

export class TooManyRequestsException extends HttpException {
  constructor(message: string, readonly retryAfterSeconds: number) {
    super({ statusCode: 429, message, retryAfterSeconds }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/**
 * Staff authentication.
 *
 * - Access token: HS256 JWT, 15 minutes, sent as `Authorization: Bearer`.
 * - Refresh token: random 256-bit value in an httpOnly cookie; only its
 *   SHA-256 is stored. Every refresh rotates it. Presenting a token that was
 *   already rotated means it was stolen or replayed, so the whole login
 *   ("family") is revoked.
 * - Access tokens carry the family id, so logging out or an admin revoking a
 *   session cuts off access within the principal cache window (30 s).
 */
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly principalCache = new Map<string, { principal: Principal | null; expiresAt: number }>();
  private readonly usedTickets = new Map<string, number>();
  /** Shared single-use check for ws tickets (Redis in multi-instance deployments). */
  private nonceOnce: ((nonce: string, ttlMs: number) => Promise<boolean>) | null = null;

  useNonceStore(check: (nonce: string, ttlMs: number) => Promise<boolean>): void {
    this.nonceOnce = check;
  }

  constructor(
    @InjectRepository(UserEntity) private readonly users: Repository<UserEntity>,
    @InjectRepository(RoleEntity) private readonly roles: Repository<RoleEntity>,
    @InjectRepository(RefreshTokenEntity) private readonly refreshTokens: Repository<RefreshTokenEntity>,
    @InjectRepository(PasswordResetTokenEntity) private readonly resetTokens: Repository<PasswordResetTokenEntity>,
    private readonly audit: AuditService,
    private readonly rateLimiter: RateLimiterService,
    private readonly mail: MailService,
    @Optional() @InjectRepository(DomainEntity) private readonly domains?: Repository<DomainEntity>,
  ) {}

  private readonly domainCache = new Map<string, { domain: UserDomain | null; expiresAt: number }>();

  /** The user's domain (cached 30 s). Null when the user has none or it no longer exists. */
  async domainOf(domainId: string | null | undefined): Promise<UserDomain | null> {
    if (!domainId || !this.domains) return null;
    const key = domainId.toLowerCase();
    const cached = this.domainCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.domain;
    const row = await this.domains.findOne({ where: { domainId } });
    const domain = row
      ? {
          domainId: row.domainId,
          domainCode: row.domainCode,
          displayName: row.displayName,
          organizationName: row.organizationName,
          industry: industryOf(row.industryType),
        }
      : null;
    this.domainCache.set(key, { domain, expiresAt: Date.now() + PRINCIPAL_CACHE_MS });
    return domain;
  }

  /* ───────────────────────────── login ───────────────────────────── */

  async login(emailInput: string, password: string, meta: ClientMeta = {}): Promise<SessionTokens> {
    const email = normalizeEmail(emailInput);
    const policy = authPolicy();
    const windowMs = policy.loginWindowMinutes * 60_000;

    const [byIp, byEmail] = await Promise.all([
      this.rateLimiter.hit(`login:ip:${meta.ip || 'unknown'}`, policy.loginLimitPerIp, windowMs),
      this.rateLimiter.hit(`login:email:${email}`, policy.loginLimitPerEmail, windowMs),
    ]);
    if (!byIp.allowed || !byEmail.allowed) {
      const retry = Math.ceil(Math.max(byIp.retryAfterMs, byEmail.retryAfterMs) / 1000);
      this.audit.record({
        action: 'auth.login',
        resourceType: 'user',
        resourceId: email,
        outcome: 'denied',
        category: 'security',
        actor: { type: 'anonymous', id: email },
        metadata: { reason: 'rate_limited' },
      });
      throw new TooManyRequestsException('Too many login attempts. Try again later.', retry);
    }

    const user = email
      ? await this.users.findOne({ where: { email }, select: this.userColumnsWithHash() })
      : null;

    if (!user) {
      // Same work as a real check, so response time does not reveal accounts.
      await verifyPassword(password, await dummyPasswordHash());
      this.recordLoginFailure(email, null, 'unknown_user');
      throw new UnauthorizedException('Invalid email or password.');
    }

    const now = new Date();
    if (user.lockedUntil && user.lockedUntil > now) {
      this.recordLoginFailure(email, user, 'locked');
      throw new UnauthorizedException('Account is temporarily locked. Try again later or contact an administrator.');
    }

    const valid = await verifyPassword(password, user.passwordHash);
    if (!valid || !user.isActive) {
      if (!valid) {
        user.failedLoginCount = (user.failedLoginCount || 0) + 1;
        if (user.failedLoginCount >= policy.maxFailedLogins) {
          user.lockedUntil = new Date(now.getTime() + policy.lockoutMinutes * 60_000);
          user.failedLoginCount = 0;
          this.audit.record({
            action: 'auth.account_locked',
            resourceType: 'user',
            resourceId: user.userId,
            category: 'security',
            actor: { type: 'anonymous', id: email },
            metadata: { lockoutMinutes: policy.lockoutMinutes },
          });
        }
        await this.users.update({ userId: user.userId }, {
          failedLoginCount: user.failedLoginCount,
          lockedUntil: user.lockedUntil,
        });
      }
      this.recordLoginFailure(email, user, valid ? 'inactive' : 'bad_password');
      throw new UnauthorizedException('Invalid email or password.');
    }

    const role = await this.roleCodeOf(user.roleId);
    const userDomain = await this.domainOf(user.domainId);
    if (!role || !permissionsFor(role, userDomain?.industry).length) {
      this.recordLoginFailure(email, user, 'no_role');
      throw new UnauthorizedException('This account has no valid role. Contact an administrator.');
    }

    await this.users.update({ userId: user.userId }, { failedLoginCount: 0, lockedUntil: null, lastLoginAt: now });
    await this.rateLimiter.reset(`login:email:${email}`);

    const tokens = await this.issueSession(user, role, randomUUID(), meta);
    this.audit.record({
      action: 'auth.login',
      resourceType: 'user',
      resourceId: user.userId,
      category: 'auth',
      actor: { type: 'user', id: user.userId, role },
      metadata: { sessionId: tokens.sessionId },
    });
    return tokens.session;
  }

  private recordLoginFailure(email: string, user: UserEntity | null, reason: string): void {
    this.audit.record({
      action: 'auth.login',
      resourceType: 'user',
      resourceId: user?.userId ?? email,
      outcome: 'failure',
      category: 'auth',
      actor: { type: 'anonymous', id: email || 'unknown' },
      metadata: { reason },
    });
  }

  /* ───────────────────────────── refresh / logout ───────────────────────────── */

  async refresh(refreshToken: string | undefined, meta: ClientMeta = {}): Promise<SessionTokens> {
    if (!refreshToken) throw new UnauthorizedException('No session.');
    const stored = await this.refreshTokens.findOne({ where: { tokenHash: sha256Hex(refreshToken) } });
    if (!stored) throw new UnauthorizedException('Session not recognised.');

    const now = new Date();
    if (stored.revokedAt) {
      // A rotated token came back: treat the family as compromised — unless
      // it was rotated a moment ago (two tabs refreshing at once).
      const justRotated =
        stored.revokedReason === 'rotated' && stored.revokedAt.getTime() > now.getTime() - REFRESH_RACE_GRACE_MS;
      if (stored.replacedByTokenId && !justRotated) {
        await this.revokeFamily(stored.familyId, 'refresh_token_reuse');
        this.audit.record({
          action: 'auth.refresh_token_reuse',
          resourceType: 'session',
          resourceId: stored.familyId,
          outcome: 'denied',
          category: 'security',
          actor: { type: 'user', id: stored.userId },
        });
      }
      throw new UnauthorizedException('Session has ended. Sign in again.');
    }
    if (stored.expiresAt <= now) throw new UnauthorizedException('Session expired. Sign in again.');

    const user = await this.users.findOne({ where: { userId: stored.userId } });
    const role = user ? await this.roleCodeOf(user.roleId) : null;
    if (!user || !user.isActive || !role) {
      await this.revokeFamily(stored.familyId, 'user_inactive');
      throw new UnauthorizedException('Account is not active.');
    }

    const next = await this.issueSession(user, role, stored.familyId, meta);
    await this.refreshTokens.update(
      { tokenId: stored.tokenId },
      { revokedAt: now, revokedReason: 'rotated', replacedByTokenId: next.tokenId, lastUsedAt: now },
    );
    return next.session;
  }

  async logout(refreshToken: string | undefined, principal?: Principal): Promise<void> {
    let familyId = principal?.sessionId;
    if (!familyId && refreshToken) {
      const stored = await this.refreshTokens.findOne({ where: { tokenHash: sha256Hex(refreshToken) } });
      familyId = stored?.familyId;
    }
    if (!familyId) return;
    await this.revokeFamily(familyId, 'logout');
    this.audit.record({
      action: 'auth.logout',
      resourceType: 'session',
      resourceId: familyId,
      category: 'auth',
      actor: principal ? { type: 'user', id: principal.userId, role: principal.role } : { type: 'anonymous' },
    });
  }

  /** Active logins of a user (one row per family, newest token's details). */
  async listSessions(userId: string): Promise<Array<{ sessionId: string; createdAt: Date; lastUsedAt: Date | null; expiresAt: Date; ip: string | null; userAgent: string | null }>> {
    const tokens = await this.refreshTokens.find({ where: { userId }, order: { createdAt: 'DESC' }, take: 200 });
    const now = Date.now();
    const seen = new Set<string>();
    const sessions = [];
    for (const token of tokens) {
      if (token.revokedAt || token.expiresAt.getTime() <= now || seen.has(token.familyId)) continue;
      seen.add(token.familyId);
      sessions.push({
        sessionId: token.familyId,
        createdAt: token.createdAt,
        lastUsedAt: token.lastUsedAt,
        expiresAt: token.expiresAt,
        ip: token.createdByIp,
        userAgent: token.userAgent,
      });
    }
    return sessions;
  }

  async revokeSession(userId: string, sessionId: string, reason = 'revoked'): Promise<boolean> {
    const token = await this.refreshTokens.findOne({ where: { userId, familyId: sessionId } });
    if (!token) return false;
    await this.revokeFamily(sessionId, reason);
    return true;
  }

  async revokeAllSessions(userId: string, reason: string): Promise<number> {
    const tokens = await this.refreshTokens.find({ where: { userId } });
    const families = new Set(tokens.filter((token) => !token.revokedAt).map((token) => token.familyId));
    for (const family of families) await this.revokeFamily(family, reason);
    return families.size;
  }

  private async revokeFamily(familyId: string, reason: string): Promise<void> {
    const tokens = await this.refreshTokens.find({ where: { familyId } });
    const now = new Date();
    for (const token of tokens) {
      if (!token.revokedAt) {
        await this.refreshTokens.update({ tokenId: token.tokenId }, { revokedAt: now, revokedReason: reason });
      }
    }
    for (const key of this.principalCache.keys()) {
      if (key.endsWith(`:${familyId.toLowerCase()}`)) this.principalCache.delete(key);
    }
  }

  private async issueSession(
    user: UserEntity,
    role: string,
    familyId: string,
    meta: ClientMeta,
  ): Promise<{ session: SessionTokens; tokenId: string; sessionId: string }> {
    const policy = authPolicy();
    const refreshToken = randomToken(32);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + policy.refreshTokenDays * 86_400_000);
    const saved = await this.refreshTokens.save(
      this.refreshTokens.create({
        userId: user.userId,
        familyId,
        tokenHash: sha256Hex(refreshToken),
        expiresAt,
        createdAt: now,
        lastUsedAt: null,
        revokedAt: null,
        revokedReason: null,
        replacedByTokenId: null,
        createdByIp: meta.ip?.slice(0, 64) ?? null,
        userAgent: meta.userAgent?.slice(0, 255) ?? null,
      }),
    );
    const access = signAccessToken({ userId: user.userId, role, sessionId: familyId });
    return {
      tokenId: saved.tokenId,
      sessionId: familyId,
      session: {
        accessToken: access.token,
        accessTokenExpiresAt: access.expiresAt,
        refreshToken,
        refreshTokenExpiresAt: expiresAt.getTime(),
        user: toPublicUser(user, role, await this.domainOf(user.domainId)),
      },
    };
  }

  /* ───────────────────────────── request authentication ───────────────────────────── */

  /**
   * Turn a bearer token into a principal, or null. Confirms the user is still
   * active and the session (refresh family) is still live, cached briefly.
   */
  async authenticate(token: string | undefined): Promise<{ principal: Principal | null; reason?: string }> {
    const verification = verifyAccessToken(token);
    if (!verification.ok) return { principal: null, reason: verification.reason };
    const principal = await this.resolvePrincipal(verification.claims);
    return principal ? { principal } : { principal: null, reason: 'session_ended' };
  }

  private async resolvePrincipal(claims: Pick<AccessTokenClaims, 'sub' | 'sid'>): Promise<Principal | null> {
    const key = `${claims.sub}:${claims.sid}`.toLowerCase();
    const cached = this.principalCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.principal;

    const [user, familyTokens] = await Promise.all([
      this.users.findOne({ where: { userId: claims.sub } }),
      this.refreshTokens.find({ where: { familyId: claims.sid } }),
    ]);
    const now = Date.now();
    const live = familyTokens.some(
      (token) => sameId(token.userId, claims.sub) && !token.revokedAt && token.expiresAt.getTime() > now,
    );
    const role = user ? await this.roleCodeOf(user.roleId) : null;
    // A super admin works across all domains; everyone else only in their own.
    const domain = user && role !== 'super_admin' ? await this.domainOf(user.domainId) : null;

    const principal: Principal | null =
      user && user.isActive && live && role
        ? {
            userId: user.userId,
            name: user.name,
            email: user.email,
            role,
            permissions: permissionsFor(role, domain?.industry),
            sessionId: claims.sid,
            agentId: user.agentId,
            domainId: role === 'super_admin' ? null : (user.domainId ?? null),
            industry: domain?.industry ?? null,
          }
        : null;
    if (this.principalCache.size > 5000) this.principalCache.clear();
    this.principalCache.set(key, { principal, expiresAt: now + PRINCIPAL_CACHE_MS });
    return principal;
  }

  /** Drop cached principals of a user after a role or status change. */
  forgetUser(userId: string): void {
    for (const key of this.principalCache.keys()) {
      if (key.startsWith(`${userId.toLowerCase()}:`)) this.principalCache.delete(key);
    }
  }

  async me(principal: Principal): Promise<PublicUser> {
    const user = await this.users.findOne({ where: { userId: principal.userId } });
    if (!user) throw new UnauthorizedException();
    return toPublicUser(user, principal.role, await this.domainOf(principal.domainId));
  }

  /* ───────────────────────────── websocket tickets ───────────────────────────── */

  /**
   * Browsers cannot put an Authorization header on a websocket, and a token
   * in the URL ends up in proxy logs. The page instead asks for a 60-second,
   * single-use ticket for one purpose and puts that in the URL.
   */
  issueWsTicket(principal: Principal, purpose: string): { ticket: string; expiresInSeconds: number } {
    const body = Buffer.from(
      JSON.stringify({ u: principal.userId, s: principal.sessionId, p: purpose, n: randomToken(12) }),
    ).toString('base64url');
    return { ticket: `${body}.${signValue('ws-ticket', body, WS_TICKET_SECONDS)}`, expiresInSeconds: WS_TICKET_SECONDS };
  }

  async consumeWsTicket(ticket: string | null | undefined, purpose: string, required: Permission[]): Promise<Principal | null> {
    const text = String(ticket || '');
    const dot = text.indexOf('.');
    if (dot <= 0) return null;
    const body = text.slice(0, dot);
    if (!verifySignedValue('ws-ticket', body, text.slice(dot + 1))) return null;

    let claims: { u: string; s: string; p: string; n: string };
    try {
      claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (claims.p !== purpose) return null;

    const now = Date.now();
    if (this.nonceOnce) {
      if (!(await this.nonceOnce(`ws-ticket:${claims.n}`, WS_TICKET_SECONDS * 1000))) return null;
    } else {
      for (const [nonce, expiry] of this.usedTickets) if (expiry <= now) this.usedTickets.delete(nonce);
      if (this.usedTickets.has(claims.n)) return null;
      this.usedTickets.set(claims.n, now + WS_TICKET_SECONDS * 1000);
    }

    const principal = await this.resolvePrincipal({ sub: claims.u, sid: claims.s });
    if (!principal || !required.every((permission) => principal.permissions.includes(permission))) return null;
    return principal;
  }

  /* ───────────────────────────── passwords ───────────────────────────── */

  async changePassword(principal: Principal, currentPassword: string, newPassword: string): Promise<void> {
    const user = await this.users.findOne({ where: { userId: principal.userId }, select: this.userColumnsWithHash() });
    if (!user || !(await verifyPassword(currentPassword, user.passwordHash))) {
      this.audit.record({ action: 'auth.password_change', resourceType: 'user', resourceId: principal.userId, outcome: 'failure', category: 'auth' });
      throw new UnauthorizedException('Current password is incorrect.');
    }
    await this.setPassword(user, newPassword);
    // Keep this login, end every other one.
    const tokens = await this.refreshTokens.find({ where: { userId: user.userId } });
    for (const family of new Set(tokens.filter((t) => !t.revokedAt && !sameId(t.familyId, principal.sessionId)).map((t) => t.familyId))) {
      await this.revokeFamily(family, 'password_changed');
    }
    this.audit.record({ action: 'auth.password_change', resourceType: 'user', resourceId: user.userId, category: 'auth' });
  }

  /**
   * Self-service reset request. Always succeeds from the caller's point of
   * view, so it cannot be used to find out which emails have accounts.
   */
  async requestPasswordReset(emailInput: string, resetUrlBase: string, meta: ClientMeta = {}): Promise<void> {
    const email = normalizeEmail(emailInput);
    const limit = await this.rateLimiter.hit(`reset:ip:${meta.ip || 'unknown'}`, 5, 3_600_000);
    if (!limit.allowed) throw new TooManyRequestsException('Too many reset requests. Try again later.', Math.ceil(limit.retryAfterMs / 1000));

    const user = email ? await this.users.findOne({ where: { email } }) : null;
    this.audit.record({
      action: 'auth.password_reset_requested',
      resourceType: 'user',
      resourceId: user?.userId ?? email,
      outcome: user ? 'success' : 'failure',
      category: 'auth',
      actor: { type: 'anonymous', id: email || 'unknown' },
    });
    if (!user || !user.isActive) return;

    const token = await this.createResetToken(user.userId, 'self');
    const link = `${resetUrlBase.replace(/\/+$/, '')}/auth/reset-password/change?token=${encodeURIComponent(token)}`;
    const result = await this.mail.send({
      to: user.email,
      subject: 'Reset your IVR admin password',
      text: `A password reset was requested for your account.\n\nOpen this link within ${authPolicy().resetTokenMinutes} minutes to choose a new password:\n${link}\n\nIf you did not ask for this, ignore this email.`,
    });
    if (result.status !== 'sent') {
      this.logger.warn(`Password reset requested for user ${user.userId} but no email was sent (${result.status}). An administrator can issue a reset link.`);
    }
  }

  /** Admin-issued reset link (shown once to the admin, who passes it on). */
  async issueResetLinkFor(userId: string, resetUrlBase: string): Promise<{ link: string; expiresAt: Date }> {
    const token = await this.createResetToken(userId, 'admin');
    const minutes = authPolicy().resetTokenMinutes;
    return {
      link: `${resetUrlBase.replace(/\/+$/, '')}/auth/reset-password/change?token=${encodeURIComponent(token)}`,
      expiresAt: new Date(Date.now() + minutes * 60_000),
    };
  }

  async resetPassword(token: string, newPassword: string): Promise<void> {
    const stored = token ? await this.resetTokens.findOne({ where: { tokenHash: sha256Hex(token) } }) : null;
    if (!stored || stored.usedAt || stored.expiresAt <= new Date()) {
      this.audit.record({ action: 'auth.password_reset', resourceType: 'user', resourceId: stored?.userId ?? '-', outcome: 'failure', category: 'auth', actor: { type: 'anonymous' } });
      throw new UnauthorizedException('This reset link is invalid or has expired.');
    }
    const user = await this.users.findOne({ where: { userId: stored.userId } });
    if (!user || !user.isActive) throw new UnauthorizedException('This reset link is invalid or has expired.');

    await this.setPassword(user, newPassword);
    await this.resetTokens.update({ resetId: stored.resetId }, { usedAt: new Date() });
    await this.users.update({ userId: user.userId }, { failedLoginCount: 0, lockedUntil: null });
    await this.revokeAllSessions(user.userId, 'password_reset');
    this.audit.record({ action: 'auth.password_reset', resourceType: 'user', resourceId: user.userId, category: 'auth', actor: { type: 'user', id: user.userId } });
  }

  /** Validates the policy, hashes and stores. Used by users admin too. */
  async setPassword(user: Pick<UserEntity, 'userId' | 'email'>, password: string): Promise<void> {
    const problems = passwordProblems(password, user.email);
    if (problems.length) throw new HttpException({ statusCode: 400, message: problems }, 400);
    await this.users.update({ userId: user.userId }, {
      passwordHash: await hashPassword(password),
      passwordChangedAt: new Date(),
      mustChangePassword: false,
      updatedAt: new Date(),
    });
  }

  private async createResetToken(userId: string, requestedBy: 'self' | 'admin'): Promise<string> {
    // One live link at a time: older unused ones stop working.
    const open = await this.resetTokens.find({ where: { userId } });
    for (const row of open) if (!row.usedAt) await this.resetTokens.update({ resetId: row.resetId }, { usedAt: new Date() });

    const token = randomToken(32);
    await this.resetTokens.save(
      this.resetTokens.create({
        userId,
        tokenHash: sha256Hex(token),
        expiresAt: new Date(Date.now() + authPolicy().resetTokenMinutes * 60_000),
        usedAt: null,
        createdAt: new Date(),
        requestedBy,
      }),
    );
    return token;
  }

  /* ───────────────────────────── helpers ───────────────────────────── */

  async roleCodeOf(roleId: string): Promise<string | null> {
    const role = await this.roles.findOne({ where: { roleId } });
    return role?.roleCode ?? null;
  }

  private userColumnsWithHash(): (keyof UserEntity)[] {
    return [
      'userId', 'name', 'email', 'passwordHash', 'roleId', 'isActive', 'failedLoginCount',
      'lockedUntil', 'lastLoginAt', 'passwordChangedAt', 'mustChangePassword', 'agentId', 'createdAt', 'updatedAt',
    ];
  }
}

/** SQL Server returns GUIDs upper-case; tokens may carry them lower-case. */
export function sameId(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();
}

export function normalizeEmail(value: unknown): string {
  return String(value ?? '').trim().toLowerCase().slice(0, 180);
}

export function toPublicUser(user: UserEntity, role: string, domain: UserDomain | null = null): PublicUser {
  const ownDomain = role === 'super_admin' ? null : domain;
  return {
    id: user.userId,
    name: user.name,
    email: user.email,
    role,
    permissions: permissionsFor(role, ownDomain?.industry),
    agentId: user.agentId,
    mustChangePassword: Boolean(user.mustChangePassword),
    domain: ownDomain,
  };
}
