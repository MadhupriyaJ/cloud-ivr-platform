import { useCallback, useEffect, useState } from 'react';
import { authJson, useAuthContext } from '@/auth';
import { formatDateTime, getErrorText, IvrPageHeader, IvrToast, useToast } from './admin';

type Toast = { kind: 'success' | 'danger'; text: string } | null;
type NotificationRow = {
  notificationId: string;
  notificationType: string;
  channel: string;
  toNumber: string | null;
  status: string;
  statusReason: string | null;
  attempts: number;
  scheduledFor: string;
  nextAttemptAt: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
};
type Settings = {
  enabled: boolean;
  offsetsHours: number[];
  sweepMinutes: number;
  quietStartHour: number;
  quietEndHour: number;
  voiceEnabled: boolean;
  maxAttempts: number;
  smsConfigured: boolean;
  requireDlt: boolean;
  dltTemplateConfigured: boolean;
};

const STATUSES = ['', 'queued', 'sent', 'delivered', 'undelivered', 'failed', 'skipped'];

const tone = (status: string) =>
  status === 'delivered' || status === 'sent' ? 'badge-success' : status === 'queued' || status === 'sending' ? 'badge-primary' : status === 'skipped' ? 'badge-light' : 'badge-danger';

/** Appointment reminders: what was sent, what is queued, what failed. */
const NotificationsPage = () => {
  const { hasPermission } = useAuthContext();
  const [rows, setRows] = useState<NotificationRow[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<Toast>(null);
  useToast(toast, () => setToast(null));

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [list, config] = await Promise.all([
        authJson<{ items: NotificationRow[] }>(`/api/notifications?limit=200${status ? `&status=${status}` : ''}`),
        authJson<Settings>('/api/notifications/settings')
      ]);
      setRows(list.items);
      setSettings(config);
    } catch (error) {
      setToast({ kind: 'danger', text: getErrorText(error) });
    } finally {
      setBusy(false);
    }
  }, [status]);

  useEffect(() => {
    void load();
  }, [load]);

  const runNow = async () => {
    setBusy(true);
    try {
      const result = await authJson<{ scheduled: number; processed: number }>('/api/notifications/run', { method: 'POST' });
      setToast({ kind: 'success', text: `${result.scheduled} reminder(s) scheduled, ${result.processed} sent or attempted.` });
      await load();
    } catch (error) {
      setToast({ kind: 'danger', text: getErrorText(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="container-fluid grid gap-5">
      <IvrPageHeader
        title="Appointment Reminders"
        description="SMS (and optional call) reminders before appointments, with delivery status."
        actions={
          <div className="flex gap-2">
            <button className="btn btn-light" disabled={busy} onClick={() => void load()}>Reload</button>
            {hasPermission('notifications:write') && (
              <button className="btn btn-primary" disabled={busy} onClick={() => void runNow()}>Run now</button>
            )}
          </div>
        }
      />

      {settings && (
        <div className="card">
          <div className="card-body grid md:grid-cols-4 gap-3 text-sm">
            <div>
              <div className="text-gray-600 text-xs">Automatic reminders</div>
              <div className="font-semibold">{settings.enabled ? `On, every ${settings.sweepMinutes} min` : 'Off (REMINDERS_ENABLED)'}</div>
            </div>
            <div>
              <div className="text-gray-600 text-xs">Sent before the appointment</div>
              <div className="font-semibold">{settings.offsetsHours.map((hours) => `${hours} h`).join(', ')}</div>
            </div>
            <div>
              <div className="text-gray-600 text-xs">Quiet hours</div>
              <div className="font-semibold">{settings.quietStartHour}:00 – {settings.quietEndHour}:00</div>
            </div>
            <div>
              <div className="text-gray-600 text-xs">SMS / DLT</div>
              <div className={`font-semibold ${!settings.smsConfigured || (settings.requireDlt && !settings.dltTemplateConfigured) ? 'text-danger' : ''}`}>
                {!settings.smsConfigured
                  ? 'SMS not configured'
                  : settings.dltTemplateConfigured
                    ? 'DLT template set'
                    : settings.requireDlt
                      ? 'DLT template missing — reminders blocked'
                      : 'No DLT template id'}
              </div>
            </div>
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-header">
          <h3 className="card-title">{rows.length} notifications</h3>
          <select className="select select-sm w-44" value={status} onChange={(event) => setStatus(event.target.value)}>
            {STATUSES.map((value) => (
              <option key={value} value={value}>{value || 'All statuses'}</option>
            ))}
          </select>
        </div>
        <div className="card-table scrollable-x-auto">
          <table className="table align-middle text-sm">
            <thead>
              <tr>
                <th>Due</th>
                <th>To</th>
                <th>Channel</th>
                <th>Status</th>
                <th>Attempts</th>
                <th>Sent / delivered</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={6} className="text-center text-gray-600 py-6">{busy ? 'Loading…' : 'No notifications.'}</td>
                </tr>
              )}
              {rows.map((row) => (
                <tr key={row.notificationId}>
                  <td>{formatDateTime(row.scheduledFor)}</td>
                  <td className="font-mono text-xs">{row.toNumber || '-'}</td>
                  <td>{row.channel}</td>
                  <td>
                    <span className={`badge badge-sm badge-outline ${tone(row.status)}`}>{row.status}</span>
                    {row.statusReason && <div className="text-xs text-gray-600 mt-1">{row.statusReason}</div>}
                  </td>
                  <td>{row.attempts}</td>
                  <td className="text-xs">
                    {formatDateTime(row.sentAt)}
                    {row.deliveredAt ? ` / ${formatDateTime(row.deliveredAt)}` : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <IvrToast toast={toast} />
    </div>
  );
};

export { NotificationsPage };
