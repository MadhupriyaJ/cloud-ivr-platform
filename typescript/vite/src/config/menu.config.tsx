import { type TMenuConfig } from '@/components/menu';

/*
 * Simple menu for the AI voice IVR. Pages that the realtime IVR does not use
 * (Telephony numbers, the old Escalations list, the Flow Engine, the n8n
 * builder and "New Domain") are hidden here only — their routes still work
 * if opened directly, so nothing is deleted.
 */
export const MENU_SIDEBAR: TMenuConfig = [
  {
    title: 'Hospital IVR',
    icon: 'phone',
    children: [
      { title: 'Overview', path: '/ivr/overview' },
      { title: 'IVR Test', path: '/ivr/test' },
      { title: 'Hospital Workspace', path: '/ivr/hospital' },
      { title: 'Conversations', path: '/ivr/conversations' },
      { title: 'Escalation Console', path: '/ivr/escalation-console' },
      { title: 'Call Recordings', path: '/ivr/recordings' },
      { title: 'Reminders', path: '/ivr/notifications' },
      { title: 'Agents', path: '/ivr/agents' }
    ]
  },
  {
    title: 'Settings',
    icon: 'setting',
    children: [
      { title: 'Domains', path: '/domains' },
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
  { title: 'Escalation Console', path: '/ivr/escalation-console' }
];

/** Permission needed to see each menu entry; mirrors the route guards and the backend. */
export const MENU_PERMISSIONS: Record<string, string[]> = {
  '/ivr/overview': ['dashboard:read'],
  '/ivr/test': ['ivr_test:use'],
  '/ivr/hospital': ['doctors:read'],
  '/ivr/conversations': ['conversations:read'],
  '/ivr/escalation-console': ['escalations:read'],
  '/ivr/agents': ['agents:read'],
  '/domains': ['ivr_config:read'],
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
