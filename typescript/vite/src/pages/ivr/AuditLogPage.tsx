import { Fragment, useCallback, useEffect, useState } from 'react';
import { authJson } from '@/auth';
import { formatDateTime, getErrorText, IvrPageHeader, IvrToast, useToast } from './admin';

type Toast = { kind: 'success' | 'danger'; text: string } | null;
type AuditRow = {
  auditId: string;
  actorType: string;
  actorId: string;
  actorRole: string | null;
  actionName: string;
  entityType: string;
  entityId: string;
  outcome: string;
  category: string;
  correlationId: string | null;
  sourceIp: string | null;
  payloadJson: string | null;
  createdAt: string;
};

const PAGE = 50;
const CATEGORIES = ['', 'auth', 'data_access', 'data_change', 'admin', 'security', 'call'];
const OUTCOMES = ['', 'success', 'failure', 'denied'];

/** Who read or changed what. Identifiers in the trail are masked at write time. */
const AuditLogPage = () => {
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [filters, setFilters] = useState({ category: '', outcome: '', action: '', resourceType: '', actorId: '' });
  const [expanded, setExpanded] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast>(null);
  const [busy, setBusy] = useState(false);
  useToast(toast, () => setToast(null));

  const load = useCallback(async (nextOffset = 0) => {
    setBusy(true);
    try {
      const params = new URLSearchParams({ limit: String(PAGE), offset: String(nextOffset) });
      for (const [key, value] of Object.entries(filters)) if (value.trim()) params.set(key, value.trim());
      const result = await authJson<{ items: AuditRow[]; total: number }>(`/api/audit-logs?${params}`);
      setRows(result.items);
      setTotal(result.total);
      setOffset(nextOffset);
    } catch (error) {
      setToast({ kind: 'danger', text: getErrorText(error) });
    } finally {
      setBusy(false);
    }
  }, [filters]);

  useEffect(() => {
    void load(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const tone = (outcome: string) =>
    outcome === 'success' ? 'badge-success' : outcome === 'denied' ? 'badge-danger' : 'badge-warning';

  return (
    <div className="container-fluid grid gap-5">
      <IvrPageHeader title="Audit Log" description="Sign-ins, patient data access and changes, admin actions and blocked requests." />

      <div className="card">
        <div className="card-body grid md:grid-cols-6 gap-3 items-end">
          <select className="select" value={filters.category} onChange={(event) => setFilters((prev) => ({ ...prev, category: event.target.value }))}>
            {CATEGORIES.map((value) => (
              <option key={value} value={value}>{value ? value.replace('_', ' ') : 'All categories'}</option>
            ))}
          </select>
          <select className="select" value={filters.outcome} onChange={(event) => setFilters((prev) => ({ ...prev, outcome: event.target.value }))}>
            {OUTCOMES.map((value) => (
              <option key={value} value={value}>{value || 'All outcomes'}</option>
            ))}
          </select>
          <input className="input" placeholder="Action (e.g. patient.lookup)" value={filters.action} onChange={(event) => setFilters((prev) => ({ ...prev, action: event.target.value }))} />
          <input className="input" placeholder="Resource type" value={filters.resourceType} onChange={(event) => setFilters((prev) => ({ ...prev, resourceType: event.target.value }))} />
          <input className="input" placeholder="User id" value={filters.actorId} onChange={(event) => setFilters((prev) => ({ ...prev, actorId: event.target.value }))} />
          <button className="btn btn-primary justify-center" disabled={busy} onClick={() => void load(0)}>Search</button>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <h3 className="card-title">{total} events</h3>
          <div className="flex gap-2">
            <button className="btn btn-sm btn-light" disabled={busy || offset === 0} onClick={() => void load(Math.max(0, offset - PAGE))}>Newer</button>
            <button className="btn btn-sm btn-light" disabled={busy || offset + PAGE >= total} onClick={() => void load(offset + PAGE)}>Older</button>
          </div>
        </div>
        <div className="card-table scrollable-x-auto">
          <table className="table align-middle text-sm">
            <thead>
              <tr>
                <th>When</th>
                <th>Who</th>
                <th>Action</th>
                <th>Resource</th>
                <th>Outcome</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <Fragment key={row.auditId}>
                  <tr className="cursor-pointer" onClick={() => setExpanded(expanded === row.auditId ? null : row.auditId)}>
                    <td className="whitespace-nowrap">{formatDateTime(row.createdAt)}</td>
                    <td>
                      <div className="text-gray-900">{row.actorType === 'user' ? row.actorId.slice(0, 8) : row.actorId}</div>
                      <div className="text-xs text-gray-600">{row.actorRole ?? row.actorType}</div>
                    </td>
                    <td className="font-mono text-xs">{row.actionName}</td>
                    <td className="text-xs">
                      {row.entityType} · {row.entityId}
                    </td>
                    <td>
                      <span className={`badge badge-sm badge-outline ${tone(row.outcome)}`}>{row.outcome}</span>
                    </td>
                  </tr>
                  {expanded === row.auditId && (
                    <tr>
                      <td colSpan={5} className="bg-gray-50 text-xs font-mono whitespace-pre-wrap">
                        correlation {row.correlationId ?? '-'} · ip {row.sourceIp ?? '-'} · {row.category}
                        {row.payloadJson ? `\n${row.payloadJson}` : ''}
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <IvrToast toast={toast} />
    </div>
  );
};

export { AuditLogPage };
