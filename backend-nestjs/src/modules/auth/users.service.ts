import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RoleEntity, UserEntity } from './auth.entities';
import { AuthService, normalizeEmail, toPublicUser, UserDomain } from './auth.service';
import { randomToken } from './auth-crypto';
import { canManageRole, isRoleCode, ROLE_LABELS, roleFitsDomain } from './permissions';
import type { Principal } from './auth.decorators';
import { AuditService } from '../audit/audit.service';
import { CreateUserDto, UpdateUserDto } from './dto/auth.dto';

export type StaffUserView = ReturnType<typeof toPublicUser> & {
  isActive: boolean;
  lockedUntil: Date | null;
  lastLoginAt: Date | null;
  createdAt: Date;
};

const sameId = (a: string | null | undefined, b: string | null | undefined) =>
  Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();

/**
 * Staff account administration.
 *
 * Super admin: every user of every domain, may create other super admins and
 * move users between domains. Domain admin (Hospital Admin, Bank Admin): only
 * users of their own domain, only with roles of that domain's industry; new
 * users always join the admin's own domain.
 */
@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(UserEntity) private readonly users: Repository<UserEntity>,
    @InjectRepository(RoleEntity) private readonly roles: Repository<RoleEntity>,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  async list(actor: Principal): Promise<StaffUserView[]> {
    const [users, roles] = await Promise.all([
      this.users.find({
        where: actor.role === 'super_admin' ? {} : { domainId: actor.domainId ?? '00000000-0000-0000-0000-000000000000' },
        order: { createdAt: 'DESC' },
        take: 500,
      }),
      this.roles.find(),
    ]);
    const codeById = new Map(roles.map((role) => [role.roleId.toLowerCase(), role.roleCode ?? '']));
    return Promise.all(users.map((user) => this.view(user, codeById.get(user.roleId.toLowerCase()) ?? '')));
  }

  async create(actor: Principal, payload: CreateUserDto, appUrl: string): Promise<{ user: StaffUserView; setupLink?: string; setupLinkExpiresAt?: Date }> {
    if (!canManageRole(actor.role, payload.role)) throw new ForbiddenException('You cannot create a user with this role.');
    const domain = await this.targetDomain(actor, payload.role, payload.domainId);
    const email = normalizeEmail(payload.email);
    if (await this.users.findOne({ where: { email } })) throw new ConflictException('A user with this email already exists.');

    const roleId = await this.roleIdFor(payload.role);
    const now = new Date();
    const saved = await this.users.save(
      this.users.create({
        name: payload.name.trim(),
        email,
        // Unusable until a password is set (no scrypt hash can match this).
        passwordHash: `disabled$${randomToken(16)}`,
        roleId,
        isActive: true,
        failedLoginCount: 0,
        lockedUntil: null,
        lastLoginAt: null,
        passwordChangedAt: null,
        mustChangePassword: false,
        agentId: payload.agentId ?? null,
        domainId: domain?.domainId ?? null,
        createdAt: now,
        updatedAt: now,
      }),
    );

    let setup: { link: string; expiresAt: Date } | undefined;
    if (payload.password) {
      await this.auth.setPassword(saved, payload.password);
      await this.users.update({ userId: saved.userId }, { mustChangePassword: true });
    } else {
      setup = await this.auth.issueResetLinkFor(saved.userId, appUrl);
    }

    this.audit.record({
      action: 'users.create',
      resourceType: 'user',
      resourceId: saved.userId,
      category: 'admin',
      metadata: { role: payload.role, email, domain: domain?.domainCode ?? null },
    });
    const fresh = await this.findOrFail(saved.userId);
    return { user: await this.view(fresh, payload.role), setupLink: setup?.link, setupLinkExpiresAt: setup?.expiresAt };
  }

  async update(actor: Principal, userId: string, payload: UpdateUserDto): Promise<StaffUserView> {
    const user = await this.findManageable(actor, userId);
    const currentRole = (await this.auth.roleCodeOf(user.roleId)) ?? '';
    if (payload.role && !canManageRole(actor.role, payload.role)) throw new ForbiddenException('You cannot assign this role.');
    if (payload.domainId && !sameId(payload.domainId, user.domainId) && actor.role !== 'super_admin') {
      throw new ForbiddenException('Only a super admin can move a user to another domain.');
    }
    if (userId === actor.userId && (payload.role && payload.role !== currentRole || payload.isActive === false || (payload.domainId && !sameId(payload.domainId, user.domainId)))) {
      throw new BadRequestException('You cannot change your own role or domain, or deactivate yourself.');
    }
    if (currentRole === 'super_admin' && (payload.isActive === false || (payload.role && payload.role !== 'super_admin'))) {
      await this.assertAnotherActiveSuperAdmin(userId);
    }

    const nextRole = payload.role ?? currentRole;
    const nextDomainId = nextRole === 'super_admin' ? null : (payload.domainId ?? user.domainId);
    const roleOrDomainChanged = nextRole !== currentRole || !sameId(nextDomainId, user.domainId) && (nextDomainId || user.domainId);
    if (roleOrDomainChanged) await this.targetDomain(actor, nextRole, nextDomainId ?? undefined);

    const changes: Partial<UserEntity> = { updatedAt: new Date() };
    if (payload.name) changes.name = payload.name.trim();
    if (payload.role) changes.roleId = await this.roleIdFor(payload.role);
    if (payload.isActive !== undefined) changes.isActive = payload.isActive;
    if (payload.agentId !== undefined) changes.agentId = payload.agentId;
    if (roleOrDomainChanged) changes.domainId = nextDomainId;
    await this.users.update({ userId }, changes);

    if (payload.isActive === false || roleOrDomainChanged) {
      await this.auth.revokeAllSessions(userId, payload.isActive === false ? 'deactivated' : 'role_changed');
    }
    this.auth.forgetUser(userId);
    this.audit.record({
      action: 'users.update',
      resourceType: 'user',
      resourceId: userId,
      category: 'admin',
      metadata: { fields: Object.keys(payload), role: payload.role, isActive: payload.isActive, domainId: payload.domainId },
    });
    return this.view(await this.findOrFail(userId), nextRole);
  }

  async unlock(actor: Principal, userId: string): Promise<void> {
    const user = await this.findManageable(actor, userId);
    await this.users.update({ userId: user.userId }, { failedLoginCount: 0, lockedUntil: null });
    this.audit.record({ action: 'users.unlock', resourceType: 'user', resourceId: userId, category: 'admin' });
  }

  async resetLink(actor: Principal, userId: string, appUrl: string): Promise<{ link: string; expiresAt: Date }> {
    const user = await this.findManageable(actor, userId);
    const result = await this.auth.issueResetLinkFor(user.userId, appUrl);
    this.audit.record({ action: 'users.reset_link_issued', resourceType: 'user', resourceId: userId, category: 'admin' });
    return result;
  }

  async revokeSessions(actor: Principal, userId: string): Promise<number> {
    await this.findManageable(actor, userId);
    const count = await this.auth.revokeAllSessions(userId, 'revoked_by_admin');
    this.audit.record({ action: 'users.sessions_revoked', resourceType: 'user', resourceId: userId, category: 'admin', metadata: { count } });
    return count;
  }

  /**
   * The domain a user with `role` will belong to, checked against the actor:
   * a super admin has none; a domain admin's users join the admin's domain;
   * the role must exist in that domain's industry.
   */
  private async targetDomain(actor: Principal, role: string, requestedDomainId?: string | null): Promise<UserDomain | null> {
    if (role === 'super_admin') return null;
    const domainId = actor.role === 'super_admin' ? requestedDomainId : actor.domainId;
    if (actor.role !== 'super_admin' && requestedDomainId && !sameId(requestedDomainId, actor.domainId)) {
      throw new ForbiddenException('You can only add users to your own domain.');
    }
    if (!domainId) throw new BadRequestException('Choose the domain this user works in.');
    const domain = await this.auth.domainOf(domainId);
    if (!domain) throw new BadRequestException('That domain does not exist.');
    if (!roleFitsDomain(role, domain.industry)) {
      throw new BadRequestException(`${ROLE_LABELS[role as keyof typeof ROLE_LABELS] ?? role} is not a role in ${domain.displayName}.`);
    }
    return domain;
  }

  /** A user the actor may change: a role they may manage, and (for domain admins) in their own domain. 404 otherwise. */
  private async findManageable(actor: Principal, userId: string): Promise<UserEntity> {
    const user = await this.findOrFail(userId);
    if (actor.role !== 'super_admin' && !sameId(user.domainId, actor.domainId)) throw new NotFoundException('User not found.');
    const role = (await this.auth.roleCodeOf(user.roleId)) ?? '';
    if (!canManageRole(actor.role, role)) throw new ForbiddenException('You cannot manage this user.');
    return user;
  }

  private async assertAnotherActiveSuperAdmin(exceptUserId: string): Promise<void> {
    const roleId = await this.roleIdFor('super_admin');
    const admins = await this.users.find({ where: { roleId, isActive: true } });
    if (!admins.some((admin) => admin.userId.toLowerCase() !== exceptUserId.toLowerCase())) {
      throw new BadRequestException('At least one active Super Admin must remain.');
    }
  }

  private async roleIdFor(code: string): Promise<string> {
    if (!isRoleCode(code)) throw new BadRequestException(`Unknown role ${code}.`);
    const role = await this.roles.findOne({ where: { roleCode: code } });
    if (!role) throw new BadRequestException(`Role ${code} is missing; run database/mssql/014_domain_rbac.sql.`);
    return role.roleId;
  }

  private async findOrFail(userId: string): Promise<UserEntity> {
    const user = await this.users.findOne({ where: { userId } });
    if (!user) throw new NotFoundException('User not found.');
    return user;
  }

  private async view(user: UserEntity, role: string): Promise<StaffUserView> {
    return {
      ...toPublicUser(user, role, await this.auth.domainOf(user.domainId)),
      isActive: user.isActive,
      lockedUntil: user.lockedUntil && user.lockedUntil > new Date() ? user.lockedUntil : null,
      lastLoginAt: user.lastLoginAt,
      createdAt: user.createdAt,
    };
  }
}
