import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

/** Tables from 001_initial_schema.sql, extended by 006_auth_rbac.sql. */

@Entity({ name: 'Roles' })
export class RoleEntity {
  @PrimaryGeneratedColumn('uuid', { name: 'RoleId' })
  roleId!: string;

  @Column({ name: 'RoleName', type: 'nvarchar', length: 80 })
  roleName!: string;

  @Column({ name: 'RoleCode', type: 'nvarchar', length: 40, nullable: true })
  roleCode!: string | null;

  @Column({ name: 'Description', type: 'nvarchar', length: 255, nullable: true })
  description!: string | null;
}

@Entity({ name: 'Users' })
export class UserEntity {
  @PrimaryGeneratedColumn('uuid', { name: 'UserId' })
  userId!: string;

  @Column({ name: 'Name', type: 'nvarchar', length: 120 })
  name!: string;

  @Column({ name: 'Email', type: 'nvarchar', length: 180 })
  email!: string;

  @Column({ name: 'PasswordHash', type: 'nvarchar', length: 255, select: false })
  passwordHash!: string;

  @Column({ name: 'RoleId', type: 'uniqueidentifier' })
  roleId!: string;

  @Column({ name: 'IsActive', type: 'bit', default: true })
  isActive!: boolean;

  @Column({ name: 'FailedLoginCount', type: 'int', default: 0 })
  failedLoginCount!: number;

  @Column({ name: 'LockedUntil', type: 'datetime2', nullable: true })
  lockedUntil!: Date | null;

  @Column({ name: 'LastLoginAt', type: 'datetime2', nullable: true })
  lastLoginAt!: Date | null;

  @Column({ name: 'PasswordChangedAt', type: 'datetime2', nullable: true })
  passwordChangedAt!: Date | null;

  @Column({ name: 'MustChangePassword', type: 'bit', default: false })
  mustChangePassword!: boolean;

  @Column({ name: 'AgentId', type: 'uniqueidentifier', nullable: true })
  agentId!: string | null;

  /** The domain this user works in (014_domain_rbac.sql). Null = platform user (super admin only). */
  @Column({ name: 'DomainId', type: 'uniqueidentifier', nullable: true })
  domainId!: string | null;

  @Column({ name: 'CreatedAt', type: 'datetime2' })
  createdAt!: Date;

  @Column({ name: 'UpdatedAt', type: 'datetime2' })
  updatedAt!: Date;
}

@Entity({ name: 'RefreshTokens' })
export class RefreshTokenEntity {
  @PrimaryGeneratedColumn('uuid', { name: 'TokenId' })
  tokenId!: string;

  @Column({ name: 'UserId', type: 'uniqueidentifier' })
  userId!: string;

  @Column({ name: 'FamilyId', type: 'uniqueidentifier' })
  familyId!: string;

  @Column({ name: 'TokenHash', type: 'char', length: 64 })
  tokenHash!: string;

  @Column({ name: 'ExpiresAt', type: 'datetime2' })
  expiresAt!: Date;

  @Column({ name: 'CreatedAt', type: 'datetime2' })
  createdAt!: Date;

  @Column({ name: 'LastUsedAt', type: 'datetime2', nullable: true })
  lastUsedAt!: Date | null;

  @Column({ name: 'RevokedAt', type: 'datetime2', nullable: true })
  revokedAt!: Date | null;

  @Column({ name: 'RevokedReason', type: 'nvarchar', length: 80, nullable: true })
  revokedReason!: string | null;

  @Column({ name: 'ReplacedByTokenId', type: 'uniqueidentifier', nullable: true })
  replacedByTokenId!: string | null;

  @Column({ name: 'CreatedByIp', type: 'nvarchar', length: 64, nullable: true })
  createdByIp!: string | null;

  @Column({ name: 'UserAgent', type: 'nvarchar', length: 255, nullable: true })
  userAgent!: string | null;
}

@Entity({ name: 'PasswordResetTokens' })
export class PasswordResetTokenEntity {
  @PrimaryGeneratedColumn('uuid', { name: 'ResetId' })
  resetId!: string;

  @Column({ name: 'UserId', type: 'uniqueidentifier' })
  userId!: string;

  @Column({ name: 'TokenHash', type: 'char', length: 64 })
  tokenHash!: string;

  @Column({ name: 'ExpiresAt', type: 'datetime2' })
  expiresAt!: Date;

  @Column({ name: 'UsedAt', type: 'datetime2', nullable: true })
  usedAt!: Date | null;

  @Column({ name: 'CreatedAt', type: 'datetime2' })
  createdAt!: Date;

  @Column({ name: 'RequestedBy', type: 'nvarchar', length: 40, default: 'self' })
  requestedBy!: string;
}
