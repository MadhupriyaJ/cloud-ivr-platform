import { type TMenuConfig } from '@/components/menu';

/*
 * Menu of the multi-domain IVR platform. Every entry is gated by a permission
 * (MENU_PERMISSIONS), and the backend grants industry permissions only to
 * users of a domain of that industry:
 *
 *   - Hospital entries need healthcare permissions (doctors:read, ...), so a
 *     bank's staff never see them; Banking entries need banking permissions.
 *   - The super admin holds every permission and sees every section.
 *
 * Pages the realtime IVR does not use (Telephony numbers, the old Escalations
 * list, the Flow Engine, the n8n builder) are hidden here only — their routes
 * still work if opened directly.
 */
export const MENU_SIDEBAR: TMenuConfig = [
  {
    title: 'IVR',
    icon: 'phone',
    children: [
      { title: 'Overview', path: '/ivr/overview' },
      { title: 'IVR Test', path: '/ivr/test' },
      { title: 'Conversations', path: '/ivr/conversations' },
      { title: 'Escalation Console', path: '/ivr/escalation-console' },
      { title: 'Call Recordings', path: '/ivr/recordings' },
      { title: 'Agents', path: '/ivr/agents' }
    ]
  },
  {
    title: 'Hospital',
    icon: 'heart',
    children: [
      { title: 'Hospital Workspace', path: '/ivr/hospital' },
      { title: 'Reminders', path: '/ivr/notifications' }
    ]
  },
  {
    title: 'Banking',
    icon: 'bank',
    children: [{ title: 'Banking Workspace', path: '/ivr/banking' }]
  },
  {
    title: 'Settings',
    icon: 'setting',
    children: [
      { title: 'IVR Setup', path: '/domains' },
      { title: 'Integrations', path: '/ivr/integrations' },
      { title: 'Intents & Rules', path: '/ivr/intents-rules' },
      { title: 'Prompts & Tools', path: '/ivr/prompts-tools' }
    ]
  },
  {
    title: 'Administration',
    icon: 'shield-tick',
    children: [
      { title: 'Users & Roles', path: '/ivr/users' },
      { title: 'Audit Log', path: '/ivr/audit-log' },
      { title: 'Data Protection', path: '/ivr/data-protection' },
      { title: 'My Account', path: '/account' }
    ]
  }
];

/** Quick links shown in the top header bar. */
export const MENU_MEGA: TMenuConfig = [
  { title: 'Overview', path: '/ivr/overview' },
  { title: 'IVR Test', path: '/ivr/test' },
  { title: 'Hospital Workspace', path: '/ivr/hospital' },
  { title: 'Banking Workspace', path: '/ivr/banking' },
  { title: 'Escalation Console', path: '/ivr/escalation-console' }
];

/** Permission needed to see each menu entry; mirrors the route guards and the backend. */
export const MENU_PERMISSIONS: Record<string, string[]> = {
  '/ivr/overview': ['dashboard:read'],
  '/ivr/test': ['ivr_test:use'],
  '/ivr/hospital': ['doctors:read'],
  '/ivr/banking': ['bank_customers:read'],
  '/ivr/conversations': ['conversations:read'],
  '/ivr/escalation-console': ['escalations:read'],
  '/ivr/agents': ['agents:read'],
  '/domains': ['ivr_config:read'],
  '/ivr/integrations': ['integrations:manage'],
  '/ivr/intents-rules': ['ivr_config:read'],
  '/ivr/prompts-tools': ['ivr_config:read'],
  '/ivr/users': ['users:read'],
  '/ivr/audit-log': ['audit:read'],
  '/ivr/recordings': ['recordings:read'],
  '/ivr/notifications': ['notifications:read'],
  '/ivr/data-protection': ['data_protection:manage']
};

/** The menu with entries the user cannot open removed (and groups left empty dropped). */
export function menuForPermissions(menu: TMenuConfig, has: (...permissions: string[]) => boolean): TMenuConfig {
  return menu
    .map((item) => {
      if (item.children) return { ...item, children: menuForPermissions(item.children, has) };
      const required = item.path ? MENU_PERMISSIONS[item.path] : undefined;
      return !required || has(...required) ? item : null;
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item) && (!item!.children || item!.children.length > 0));
}

/** Industry of a domain's industry text, as the backend reads it (permissions.ts industryOf). */
export function industryOf(industryType: string | null | undefined): 'healthcare' | 'banking' | null {
  const text = String(industryType || '').trim().toLowerCase();
  if (['healthcare', 'hospital', 'clinic', 'health'].includes(text)) return 'healthcare';
  if (['banking', 'bank', 'finance', 'financial'].includes(text)) return 'banking';
  return null;
}
