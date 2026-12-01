import { useCallback, useEffect, useState } from 'react';
import { authJson, useAuthContext } from '@/auth';
import { formatDateTime, getErrorText, IvrPageHeader, IvrToast, useToast } from './admin';

type Toast = { kind: 'success' | 'danger'; text: string } | null;
type SessionRow = { sessionId: string; createdAt: string; lastUsedAt: string | null; ip: string | null; userAgent: string | null; current: boolean };

/** The signed-in user's own password and active sign-ins. */
const AccountPage = () => {
  const { currentUser, changeOwnPassword } = useAuthContext();
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [toast, setToast] = useState<Toast>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ current: '', next: '', confirm: '' });

  useToast(toast, () => setToast(null));

  const load = useCallback(async () => {
    try {
      setSessions((await authJson<{ items: SessionRow[] }>('/api/auth/sessions')).items);
    } catch (error) {
      setToast({ kind: 'danger', text: getErrorText(error) });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const onChangePassword = async () => {
    if (form.next !== form.confirm) {
      setToast({ kind: 'danger', text: 'The new passwords do not match.' });
      return;
    }
    setBusy(true);
    try {
      await changeOwnPassword(form.current, form.next);
      setForm({ current: '', next: '', confirm: '' });
      setToast({ kind: 'success', text: 'Password changed. Other sign-ins were ended.' });
      await load();
    } catch (error) {
      setToast({ kind: 'danger', text: getErrorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (sessionId: string) => {
    try {
      await authJson(`/api/auth/sessions/${sessionId}`, { method: 'DELETE' });
      await load();
    } catch (error) {
      setToast({ kind: 'danger', text: getErrorText(error) });
    }
  };

  return (
    <div className="container-fluid grid gap-5">
      <IvrPageHeader title="My Account" description={`${currentUser?.name ?? ''} · ${currentUser?.email ?? ''}`} />

      {currentUser?.mustChangePassword && (
        <div className="card border border-warning/40">
          <div className="card-body text-sm text-gray-800">Your administrator set a temporary password. Choose your own password to continue.</div>
        </div>
      )}

      <div className="grid xl:grid-cols-[420px_1fr] gap-5">
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Change password</h3>
          </div>
          <div className="card-body grid gap-3">
            <input className="input" type="password" autoComplete="current-password" placeholder="Current password" value={form.current} onChange={(event) => setForm((prev) => ({ ...prev, current: event.target.value }))} />
            <input className="input" type="password" autoComplete="new-password" placeholder="New password" value={form.next} onChange={(event) => setForm((prev) => ({ ...prev, next: event.target.value }))} />
            <input className="input" type="password" autoComplete="new-password" placeholder="Repeat new password" value={form.confirm} onChange={(event) => setForm((prev) => ({ ...prev, confirm: event.target.value }))} />
            <div className="text-xs text-gray-600">12+ characters, three of: lowercase, uppercase, digits, symbols.</div>
            <button className="btn btn-primary justify-center" disabled={busy || !form.current || !form.next} onClick={() => void onChangePassword()}>
              Change password
            </button>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Where you are signed in</h3>
          </div>
          <div className="card-table scrollable-x-auto">
            <table className="table align-middle text-sm">
              <thead>
                <tr>
                  <th>Signed in</th>
                  <th>Last refresh</th>
                  <th>Device</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {sessions.map((row) => (
                  <tr key={row.sessionId}>
                    <td>{formatDateTime(row.createdAt)}</td>
                    <td>{formatDateTime(row.lastUsedAt)}</td>
                    <td className="text-xs text-gray-600">
                      {row.ip ?? '-'} · {(row.userAgent ?? '').slice(0, 60)}
                    </td>
                    <td className="text-end">
                      {row.current ? (
                        <span className="badge badge-sm badge-outline badge-success">This browser</span>
                      ) : (
                        <button className="btn btn-xs btn-light" onClick={() => void revoke(row.sessionId)}>
                          Sign out
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
      <IvrToast toast={toast} />
    </div>
  );
};

export { AccountPage };
