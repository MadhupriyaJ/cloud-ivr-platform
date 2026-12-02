import { useCallback, useEffect, useState } from 'react';
import { authJson, useAuthContext } from '@/auth';
import { fetchAgents, fetchDomains } from './api';
import type { Agent, DomainConfig } from './types';
import { industryOf } from '@/config/menu.config';
import { formatDateTime, getErrorText, IvrPageHeader, IvrToast, useToast } from './admin';

type Toast = { kind: 'success' | 'danger'; text: string } | null;

type StaffUser = {
  id: string;
  name: string;
  email: string;
  role: string;
  agentId: string | null;
  domain: { domainId: string; displayName: string; organizationName: string; industry: string | null } | null;
  isActive: boolean;
  lockedUntil: string | null;
  lastLoginAt: string | null;
  createdAt: string;
};

type RoleInfo = { code: string; label: string; scope: string; permissions: string[] };

/** Whether a role can be given in a domain of `industry` (null = no domain: platform). Mirrors permissions.ts roleFitsDomain. */
const roleFits = (role: RoleInfo, industry: string | null) =>
  role.scope === 'platform' ? industry === null : industry !== null && (role.scope === 'any' || role.scope === industry);

/**
 * Staff accounts and roles. The super admin manages every domain's users and
 * chooses each user's domain; a domain admin (Hospital Admin, Bank Admin)
 * manages only their own domain's users, with that domain's roles.
 */
const UsersPage = () => {
  const { currentUser, hasPermission } = useAuthContext();
  const canWrite = hasPermission('users:write');
  const [users, setUsers] = useState<StaffUser[]>([]);
  const [roles, setRoles] = useState<RoleInfo[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [domains, setDomains] = useState<DomainConfig[]>([]);
  const superAdmin = currentUser?.role === 'super_admin';
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<Toast>(null);
  const [oneTimeLink, setOneTimeLink] = useState<{ email: string; link: string; expiresAt: string } | null>(null);
  const [form, setForm] = useState({ name: '', email: '', role: 'agent', agentId: '', domainId: '' });

  useToast(toast, () => setToast(null));

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [userList, roleList] = await Promise.all([
        authJson<{ items: StaffUser[] }>('/api/users'),
        authJson<{ items: RoleInfo[] }>('/api/auth/roles')
      ]);
      setUsers(userList.items);
      setRoles(roleList.items);
      if (hasPermission('agents:read')) setAgents(await fetchAgents().catch(() => []));
      if (superAdmin) setDomains(await fetchDomains().catch(() => []));
    } catch (error) {
      setToast({ kind: 'danger', text: `Failed to load users: ${getErrorText(error)}` });
    } finally {
      setBusy(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** Industry of a domain chosen in the form ('' = platform, super admin only). */
  const industryOfDomain = (domainId: string): string | null => {
    if (!superAdmin) return currentUser?.domain?.industry ?? null;
    if (!domainId) return null;
    return industryOf(domains.find((domain) => domain.domain_uuid === domainId)?.industry);
  };
  const rolesFor = (industry: string | null) => roles.filter((role) => roleFits(role, industry));
  const formRoles = rolesFor(industryOfDomain(form.domainId));
  const roleLabel = (code: string) => roles.find((role) => role.code === code)?.label ?? code;

  const run = async (action: () => Promise<void>, success: string) => {
    setBusy(true);
    try {
      await action();
      setToast({ kind: 'success', text: success });
      await load();
    } catch (error) {
      setToast({ kind: 'danger', text: getErrorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const onCreate = () =>
    run(async () => {
      const result = await authJson<{ user: StaffUser; setupLink?: string; setupLinkExpiresAt?: string }>('/api/users', {
        method: 'POST',
        body: JSON.stringify({
          name: form.name.trim(),
          email: form.email.trim(),
          role: form.role,
          agentId: form.agentId || undefined,
          domainId: superAdmin && form.domainId ? form.domainId : undefined
        })
      });
      if (result.setupLink) {
        setOneTimeLink({ email: result.user.email, link: result.setupLink, expiresAt: result.setupLinkExpiresAt ?? '' });
      }
      setForm({ name: '', email: '', role: 'agent', agentId: '', domainId: form.domainId });
    }, 'User created. Give them the one-time setup link.');

  const update = (user: StaffUser, changes: Record<string, unknown>, message: string) =>
    run(async () => {
      await authJson(`/api/users/${user.id}`, { method: 'PATCH', body: JSON.stringify(changes) });
    }, message);

  const issueResetLink = (user: StaffUser) =>
    run(async () => {
      const result = await authJson<{ link: string; expiresAt: string }>(`/api/users/${user.id}/reset-link`, { method: 'POST' });
      setOneTimeLink({ email: user.email, link: result.link, expiresAt: result.expiresAt });
    }, 'Reset link created.');

  return (
    <div className="container-fluid grid gap-5">
      <IvrPageHeader
        title="Users & Roles"
        description={
          superAdmin
            ? 'Staff of every domain. Each user works in one domain and only ever sees that domain; super admins see all.'
            : `Staff of ${currentUser?.domain?.displayName ?? 'your domain'}. Each role sees only the pages and actions it needs.`
        }
        actions={
          <button className="btn btn-light" onClick={() => void load()} disabled={busy}>
            Reload
          </button>
        }
      />

      {oneTimeLink && (
        <div className="card border border-warning/40">
          <div className="card-body grid gap-2">
            <div className="text-sm font-semibold text-gray-900">One-time link for {oneTimeLink.email}</div>
            <div className="text-xs text-gray-600">
              Send this to the user over a trusted channel. It works once and expires {formatDateTime(oneTimeLink.expiresAt)}. It is not shown again.
            </div>
            <div className="flex gap-2">
              <input className="input font-mono text-xs" readOnly value={oneTimeLink.link} onFocus={(event) => event.target.select()} />
              <button className="btn btn-light" onClick={() => void navigator.clipboard?.writeText(oneTimeLink.link)}>
                Copy
              </button>
              <button className="btn btn-light" onClick={() => setOneTimeLink(null)}>
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="grid xl:grid-cols-[380px_1fr] gap-5">
        {canWrite && (
          <div className="card">
            <div className="card-header">
              <h3 className="card-title">Add user</h3>
            </div>
            <div className="card-body grid gap-3">
              <input className="input" value={form.name} placeholder="Full name" onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))} />
              <input className="input" type="email" value={form.email} placeholder="Work email" onChange={(event) => setForm((prev) => ({ ...prev, email: event.target.value }))} />
              {superAdmin && (
                <select
                  className="select"
                  value={form.domainId}
                  onChange={(event) => {
                    const domainId = event.target.value;
                    const fits = rolesFor(industryOfDomain(domainId));
                    setForm((prev) => ({ ...prev, domainId, role: fits.some((role) => role.code === prev.role) ? prev.role : (fits[0]?.code ?? '') }));
                  }}
                >
                  <option value="">Platform (super admin, all domains)</option>
                  {domains.map((domain) => (
                    <option key={domain.domain_uuid} value={domain.domain_uuid}>
                      {domain.display_name} · {domain.organization_name}
                    </option>
                  ))}
                </select>
              )}
              <select className="select" value={form.role} onChange={(event) => setForm((prev) => ({ ...prev, role: event.target.value }))}>
                {formRoles.map((role) => (
                  <option key={role.code} value={role.code}>
                    {role.label}
                  </option>
                ))}
              </select>
              {form.role === 'agent' && (
                <select className="select" value={form.agentId} onChange={(event) => setForm((prev) => ({ ...prev, agentId: event.target.value }))}>
                  <option value="">Link to an agent (for the escalation console)…</option>
                  {agents.map((agent) => (
                    <option key={agent.agentId} value={agent.agentId}>
                      {agent.name} ({agent.email})
                    </option>
                  ))}
                </select>
              )}
              <div className="text-xs text-gray-600">
                The user sets their own password with a one-time link. Passwords need 12+ characters and three of: lowercase, uppercase, digits, symbols.
              </div>
              <button className="btn btn-primary justify-center" onClick={() => void onCreate()} disabled={busy || !form.name.trim() || !form.email.trim() || !formRoles.some((role) => role.code === form.role)}>
                Create user
              </button>
            </div>
          </div>
        )}

        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Staff ({users.length})</h3>
          </div>
          <div className="card-table scrollable-x-auto">
            <table className="table align-middle text-sm">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Role</th>
                  {superAdmin && <th>Domain</th>}
                  <th>Status</th>
                  <th>Last sign-in</th>
                  {canWrite && <th className="text-end">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {users.map((user) => {
                  const self = user.id.toLowerCase() === currentUser?.id.toLowerCase();
                  const manageable = canWrite && !self && (currentUser?.role === 'super_admin' || user.role !== 'super_admin');
                  return (
                    <tr key={user.id}>
                      <td>
                        <div className="font-medium text-gray-900">{user.name}{self ? ' (you)' : ''}</div>
                        <div className="text-xs text-gray-600">{user.email}</div>
                      </td>
                      <td>
                        {manageable ? (
                          <select
                            className="select select-sm"
                            value={user.role}
                            onChange={(event) => void update(user, { role: event.target.value }, 'Role changed; their sessions were ended.')}
                          >
                            {rolesFor(user.domain ? industryOf(user.domain.industry) : null).map((role) => (
                              <option key={role.code} value={role.code}>
                                {role.label}
                              </option>
                            ))}
                          </select>
                        ) : (
                          roleLabel(user.role)
                        )}
                      </td>
                      {superAdmin && <td className="text-gray-700">{user.domain?.displayName ?? 'All domains'}</td>}
                      <td>
                        {!user.isActive ? (
                          <span className="badge badge-sm badge-outline badge-danger">Inactive</span>
                        ) : user.lockedUntil ? (
                          <span className="badge badge-sm badge-outline badge-warning">Locked until {formatDateTime(user.lockedUntil)}</span>
                        ) : (
                          <span className="badge badge-sm badge-outline badge-success">Active</span>
                        )}
                      </td>
                      <td>{formatDateTime(user.lastLoginAt)}</td>
                      {canWrite && (
                        <td className="text-end">
                          {manageable && (
                            <div className="flex justify-end gap-1.5 flex-wrap">
                              {user.lockedUntil && (
                                <button className="btn btn-xs btn-light" onClick={() => void run(() => authJson(`/api/users/${user.id}/unlock`, { method: 'POST' }), 'Account unlocked.')}>
                                  Unlock
                                </button>
                              )}
                              <button className="btn btn-xs btn-light" onClick={() => void issueResetLink(user)}>
                                Reset link
                              </button>
                              <button className="btn btn-xs btn-light" onClick={() => void run(() => authJson(`/api/users/${user.id}/revoke-sessions`, { method: 'POST' }), 'Sessions ended.')}>
                                Sign out everywhere
                              </button>
                              <button
                                className={`btn btn-xs ${user.isActive ? 'btn-danger btn-outline' : 'btn-light'}`}
                                onClick={() => void update(user, { isActive: !user.isActive }, user.isActive ? 'User deactivated.' : 'User reactivated.')}
                              >
                                {user.isActive ? 'Deactivate' : 'Reactivate'}
                              </button>
                            </div>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <h3 className="card-title">What each role can do</h3>
        </div>
        <div className="card-body grid md:grid-cols-2 xl:grid-cols-3 gap-4">
          {roles.map((role) => (
            <div key={role.code} className="rounded-lg border border-gray-200 p-3">
              <div className="font-semibold text-gray-900 mb-1">{role.label}</div>
              <div className="text-xs text-gray-600 leading-relaxed">{role.permissions.join(', ')}</div>
            </div>
          ))}
        </div>
      </div>

      <IvrToast toast={toast} />
    </div>
  );
};

export { UsersPage };
