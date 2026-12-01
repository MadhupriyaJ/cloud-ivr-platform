/**
 * Roles and what each may do, by module and action.
 *
 * The matrix lives in code (not the database) so a permission can never be
 * granted by editing a row, and so the same table drives the API guard, the
 * websocket checks and the menu the frontend shows. `Roles.RoleCode` in the
 * database must match a key of ROLE_PERMISSIONS.
 */

export const ROLE_CODES = [
  'super_admin',
  'hospital_admin',
  'supervisor',
  'agent',
  'receptionist',
  'doctor',
] as const;

export type RoleCode = (typeof ROLE_CODES)[number];

export const ROLE_LABELS: Record<RoleCode, string> = {
  super_admin: 'Super Admin',
  hospital_admin: 'Hospital Admin',
  supervisor: 'Supervisor',
  agent: 'Call Center Agent',
  receptionist: 'Receptionist',
  doctor: 'Doctor',
};

/**
 * module:action. `read` = view, `write` = create/update, `delete`,
 * `manage` = privileged operations of that module.
 */
export const PERMISSIONS = [
  'dashboard:read',
  // IVR configuration: domains, intents, rules, prompts, tool definitions
  'ivr_config:read',
  'ivr_config:write',
  'ivr_config:delete',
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
  'patients:read',
  'patients:write',
  'appointments:read',
  'appointments:write',
  'doctors:read',
  'doctors:write',
  'billing:read',
  'lab_reports:read',
  'recordings:read',
  'recordings:download',
  'recordings:delete',
  'notifications:read',
  'notifications:write',
  'users:read',
  'users:write',
  'audit:read',
  'data_protection:manage',
  // Cache, bootstrap, mock APIs
  'system:manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const ALL = [...PERMISSIONS] as Permission[];

export const ROLE_PERMISSIONS: Record<RoleCode, readonly Permission[]> = {
  super_admin: ALL,
  hospital_admin: ALL.filter((permission) => permission !== 'system:manage'),
  supervisor: [
    'dashboard:read',
    'ivr_config:read',
    'ivr_test:use',
    'flows:read',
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
    'recordings:read',
    'notifications:read',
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
};

export function isRoleCode(value: unknown): value is RoleCode {
  return typeof value === 'string' && (ROLE_CODES as readonly string[]).includes(value);
}

export function permissionsFor(role: string | null | undefined): Permission[] {
  return isRoleCode(role) ? [...ROLE_PERMISSIONS[role]] : [];
}

/** True when `role` holds every permission in `required`. Unknown roles hold none. */
export function roleHasPermissions(role: string | null | undefined, required: readonly Permission[]): boolean {
  if (!required.length) return isRoleCode(role);
  const granted = new Set(permissionsFor(role));
  return required.every((permission) => granted.has(permission));
}

/**
 * Who may manage whom: only a super admin creates, edits or resets another
 * super admin; a hospital admin manages every other role.
 */
export function canManageRole(actorRole: string, targetRole: string): boolean {
  if (actorRole === 'super_admin') return true;
  if (actorRole === 'hospital_admin') return targetRole !== 'super_admin';
  return false;
}
