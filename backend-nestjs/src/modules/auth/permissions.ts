/**
 * Roles and what each may do, by module and action — per domain.
 *
 * The platform serves many domains (a hospital, a bank, ...). A super admin
 * runs the platform and sees every domain. Every other user belongs to
 * exactly one domain (Users.DomainId) and only ever sees that domain:
 *
 *   - Platform-only permissions (creating domains, phone numbers, system
 *     tools, global retention) belong to the super admin alone.
 *   - Industry permissions (patients and appointments for healthcare;
 *     customers, cards and service requests for banking) are granted only
 *     when the user's domain is of that industry, whatever the role says.
 *   - Roles themselves belong to an industry (a receptionist is a hospital
 *     role, a bank officer a banking one) or to any industry (supervisor,
 *     agent).
 *
 * The matrix lives in code (not the database) so a permission can never be
 * granted by editing a row, and so the same table drives the API guard, the
 * websocket checks and the menu the frontend shows. `Roles.RoleCode` in the
 * database must match a key of ROLE_PERMISSIONS.
 */

export const INDUSTRIES = ['healthcare', 'banking'] as const;
export type Industry = (typeof INDUSTRIES)[number];

export const ROLE_CODES = [
  'super_admin',
  'hospital_admin',
  'bank_admin',
  'supervisor',
  'agent',
  'receptionist',
  'doctor',
  'bank_officer',
] as const;

export type RoleCode = (typeof ROLE_CODES)[number];

export const ROLE_LABELS: Record<RoleCode, string> = {
  super_admin: 'Super Admin',
  hospital_admin: 'Hospital Admin',
  bank_admin: 'Bank Admin',
  supervisor: 'Supervisor',
  agent: 'Call Center Agent',
  receptionist: 'Receptionist',
  doctor: 'Doctor',
  bank_officer: 'Bank Officer',
};

/** Which domains a role may be given in: the platform (no domain), one industry, or any domain. */
export const ROLE_SCOPE: Record<RoleCode, 'platform' | 'any' | Industry> = {
  super_admin: 'platform',
  hospital_admin: 'healthcare',
  bank_admin: 'banking',
  supervisor: 'any',
  agent: 'any',
  receptionist: 'healthcare',
  doctor: 'healthcare',
  bank_officer: 'banking',
};

/** Domain administrators: manage their own domain's users and IVR set-up. */
export const DOMAIN_ADMIN_ROLES: readonly RoleCode[] = ['hospital_admin', 'bank_admin'];

/**
 * module:action. `read` = view, `write` = create/update, `delete`,
 * `manage` = privileged operations of that module.
 */
export const PERMISSIONS = [
  'dashboard:read',
  // IVR configuration of the user's domain: greeting, intents, rules, prompts, tool definitions
  'ivr_config:read',
  'ivr_config:write',
  'ivr_config:delete',
  // Create, generate and delete domains (platform)
  'domains:manage',
  // Each domain's connection to the client's own system: HMS, core banking (platform)
  'integrations:manage',
  // Browser IVR test console (opens real Azure sessions)
  'ivr_test:use',
  // Legacy flow engine and its API endpoints
  'flows:read',
  'flows:write',
  'flows:delete',
  'telephony:read',
  'telephony:write',
  'telephony:delete',
  'agents:read',
  'agents:write',
  // Set one's own availability (agents)
  'agents:presence',
  'escalations:read',
  'escalations:write',
  'escalations:manage',
  // Transcripts
  'conversations:read',
  'conversations:write',
  // Healthcare
  'patients:read',
  'patients:write',
  'appointments:read',
  'appointments:write',
  'doctors:read',
  'doctors:write',
  'billing:read',
  'lab_reports:read',
  'notifications:read',
  'notifications:write',
  // Banking
  'bank_customers:read',
  'bank_service_requests:read',
  'bank_service_requests:write',
  'bank_cards:manage',
  'recordings:read',
  'recordings:download',
  'recordings:delete',
  'users:read',
  'users:write',
  'audit:read',
  'data_protection:manage',
  // Cache, bootstrap, mock APIs
  'system:manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const ALL = [...PERMISSIONS] as Permission[];

/** Only the super admin, whatever a role lists: they change the platform, not one domain. */
export const PLATFORM_PERMISSIONS: readonly Permission[] = [
  'domains:manage',
  'integrations:manage',
  'flows:read',
  'flows:write',
  'flows:delete',
  'telephony:write',
  'telephony:delete',
  'data_protection:manage',
  'system:manage',
];

/** Granted only to users of a domain of that industry. */
export const INDUSTRY_PERMISSIONS: Record<Industry, readonly Permission[]> = {
  healthcare: [
    'patients:read',
    'patients:write',
    'appointments:read',
    'appointments:write',
    'doctors:read',
    'doctors:write',
    'billing:read',
    'lab_reports:read',
    'notifications:read',
    'notifications:write',
  ],
  banking: ['bank_customers:read', 'bank_service_requests:read', 'bank_service_requests:write', 'bank_cards:manage'],
};

const INDUSTRY_OF_PERMISSION = new Map<Permission, Industry>(
  INDUSTRIES.flatMap((industry) => INDUSTRY_PERMISSIONS[industry].map((permission) => [permission, industry] as const)),
);

const DOMAIN_ADMIN = ALL.filter((permission) => !PLATFORM_PERMISSIONS.includes(permission));

export const ROLE_PERMISSIONS: Record<RoleCode, readonly Permission[]> = {
  super_admin: ALL,
  hospital_admin: DOMAIN_ADMIN,
  bank_admin: DOMAIN_ADMIN,
  supervisor: [
    'dashboard:read',
    'ivr_config:read',
    'ivr_test:use',
    'telephony:read',
    'agents:read',
    'agents:write',
    'agents:presence',
    'escalations:read',
    'escalations:write',
    'escalations:manage',
    'conversations:read',
    'patients:read',
    'appointments:read',
    'appointments:write',
    'doctors:read',
    'billing:read',
    'lab_reports:read',
    'notifications:read',
    'bank_customers:read',
    'bank_service_requests:read',
    'bank_service_requests:write',
    'recordings:read',
    'audit:read',
  ],
  agent: [
    'dashboard:read',
    'agents:read',
    'agents:presence',
    'escalations:read',
    'escalations:write',
    'conversations:read',
    'patients:read',
    'appointments:read',
    'appointments:write',
    'doctors:read',
    'billing:read',
    'bank_customers:read',
    'bank_service_requests:read',
    'bank_service_requests:write',
  ],
  receptionist: [
    'dashboard:read',
    'patients:read',
    'patients:write',
    'appointments:read',
    'appointments:write',
    'doctors:read',
    'billing:read',
    'lab_reports:read',
    'notifications:read',
  ],
  doctor: ['dashboard:read', 'doctors:read', 'appointments:read'],
  bank_officer: [
    'dashboard:read',
    'conversations:read',
    'escalations:read',
    'escalations:write',
    'bank_customers:read',
    'bank_service_requests:read',
    'bank_service_requests:write',
    'bank_cards:manage',
  ],
};

export function isRoleCode(value: unknown): value is RoleCode {
  return typeof value === 'string' && (ROLE_CODES as readonly string[]).includes(value);
}

export function isIndustry(value: unknown): value is Industry {
  return typeof value === 'string' && (INDUSTRIES as readonly string[]).includes(value);
}

/** Industry of a domain's IndustryType as staff typed it ("Hospital", "bank", ...); null if not one we serve. */
export function industryOf(industryType: string | null | undefined): Industry | null {
  const text = String(industryType || '').trim().toLowerCase();
  if (['healthcare', 'hospital', 'clinic', 'health'].includes(text)) return 'healthcare';
  if (['banking', 'bank', 'finance', 'financial'].includes(text)) return 'banking';
  return null;
}

/**
 * What a user may do: the role's permissions, minus platform permissions for
 * everyone but the super admin, minus every industry's permissions except
 * the industry of the user's own domain.
 */
export function permissionsFor(role: string | null | undefined, industry?: string | null): Permission[] {
  if (!isRoleCode(role)) return [];
  if (role === 'super_admin') return [...ALL];
  return ROLE_PERMISSIONS[role].filter((permission) => {
    if (PLATFORM_PERMISSIONS.includes(permission)) return false;
    const owner = INDUSTRY_OF_PERMISSION.get(permission);
    return !owner || owner === industry;
  });
}

/** True when `role` (in a domain of `industry`) holds every permission in `required`. Unknown roles hold none. */
export function roleHasPermissions(role: string | null | undefined, required: readonly Permission[], industry?: string | null): boolean {
  if (!required.length) return isRoleCode(role);
  const granted = new Set(permissionsFor(role, industry));
  return required.every((permission) => granted.has(permission));
}

/** Whether `role` may be given to a user of a domain of `industry` (null = no domain: platform). */
export function roleFitsDomain(role: string, industry: string | null): boolean {
  if (!isRoleCode(role)) return false;
  const scope = ROLE_SCOPE[role];
  if (scope === 'platform') return industry === null;
  if (industry === null) return false;
  return scope === 'any' || scope === industry;
}

/**
 * Who may manage whom: only a super admin creates, edits or resets another
 * super admin; a domain admin manages every other role (inside their own
 * domain — enforced by UsersService).
 */
export function canManageRole(actorRole: string, targetRole: string): boolean {
  if (actorRole === 'super_admin') return true;
  if ((DOMAIN_ADMIN_ROLES as readonly string[]).includes(actorRole)) return targetRole !== 'super_admin';
  return false;
}
