import { IsBoolean, IsEmail, IsIn, IsOptional, IsString, IsUUID, Length, MaxLength, MinLength } from 'class-validator';
import { ROLE_CODES } from '../permissions';

export class LoginDto {
  @IsString()
  @MaxLength(180)
  email!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password!: string;
}

export class ForgotPasswordDto {
  @IsString()
  @MaxLength(180)
  email!: string;
}

export class ResetPasswordDto {
  @IsString()
  @Length(20, 200)
  token!: string;

  @IsString()
  @MaxLength(128)
  password!: string;
}

export class ChangePasswordDto {
  @IsString()
  @MaxLength(128)
  currentPassword!: string;

  @IsString()
  @MaxLength(128)
  newPassword!: string;
}

export const WS_TICKET_PURPOSES = ['ivr_test', 'agent_desk', 'realtime_gateway'] as const;
export type WsTicketPurpose = (typeof WS_TICKET_PURPOSES)[number];

export class WsTicketDto {
  @IsIn(WS_TICKET_PURPOSES as unknown as string[])
  purpose!: WsTicketPurpose;
}

export class CreateUserDto {
  @IsString()
  @Length(2, 120)
  name!: string;

  @IsEmail()
  @MaxLength(180)
  email!: string;

  @IsIn(ROLE_CODES as unknown as string[])
  role!: string;

  /** Optional: set a password now. Without it, a one-time setup link is returned. */
  @IsOptional()
  @IsString()
  @MaxLength(128)
  password?: string;

  @IsOptional()
  @IsUUID()
  agentId?: string;

  /** Domain the user works in. Super admins choose it; a domain admin's users always join the admin's own domain. */
  @IsOptional()
  @IsUUID()
  domainId?: string;
}

export class UpdateUserDto {
  @IsOptional()
  @IsString()
  @Length(2, 120)
  name?: string;

  @IsOptional()
  @IsIn(ROLE_CODES as unknown as string[])
  role?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsUUID()
  agentId?: string | null;

  /** Move the user to another domain (super admin only). */
  @IsOptional()
  @IsUUID()
  domainId?: string;
}
