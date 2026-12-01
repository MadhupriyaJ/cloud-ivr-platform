import { useCallback, useEffect, useState } from 'react';
import { authJson } from '@/auth';
import { formatDateTime, getErrorText, IvrPageHeader, IvrToast, useToast } from './admin';

type Toast = { kind: 'success' | 'danger'; text: string } | null;
type Policy = { dataType: string; retentionDays: number | null; description: string | null; updatedAt: string; updatedBy: string | null; automated: boolean };
type FoundPatient = { patientId: string; patientCode: string; fullName: string };

/** Retention periods and patient erasure (DPDP technical controls). */
const DataProtectionPage = () => {
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [toast, setToast] = useState<Toast>(null);
  const [busy, setBusy] = useState(false);
  const [lastRun, setLastRun] = useState<Record<string, number | string> | null>(null);
  const [lookupCode, setLookupCode] = useState('');
  const [patient, setPatient] = useState<FoundPatient | null>(null);
  const [reason, setReason] = useState('');
  const [confirmCode, setConfirmCode] = useState('');
  useToast(toast, () => setToast(null));

  const load = useCallback(async () => {
    try {
      const result = await authJson<{ items: Policy[] }>('/api/data-protection/retention');
      setPolicies(result.items);
      setDrafts(Object.fromEntries(result.items.map((item) => [item.dataType, item.retentionDays === null ? '' : String(item.retentionDays)])));
    } catch (error) {
      setToast({ kind: 'danger', text: getErrorText(error) });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (action: () => Promise<void>, success: string) => {
    setBusy(true);
    try {
      await action();
      setToast({ kind: 'success', text: success });
    } catch (error) {
      setToast({ kind: 'danger', text: getErrorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const save = (policy: Policy) =>
    act(async () => {
      const value = drafts[policy.dataType]?.trim();
      await authJson(`/api/data-protection/retention/${policy.dataType}`, {
        method: 'PUT',
        body: JSON.stringify({ retentionDays: value ? Number(value) : null })
      });
      await load();
    }, `Retention for ${policy.dataType} saved.`);

  const findPatient = () =>
    act(async () => {
      const result = await authJson<any>(`/api/hospital/patients/lookup?patientCode=${encodeURIComponent(lookupCode.trim())}`);
      const found = result?.patient ?? result;
      if (!found?.patientId) throw new Error('No patient with that code.');
      setPatient({ patientId: found.patientId, patientCode: found.patientCode, fullName: found.fullName });
    }, 'Patient found.');

  return (
    <div className="container-fluid grid gap-5">
      <IvrPageHeader
        title="Data Protection"
        description="How long each kind of personal data is kept, and erasure of a patient's identity. Periods are a legal decision for the hospital."
        actions={
          <button
            className="btn btn-light"
            disabled={busy}
            onClick={() => void act(async () => setLastRun((await authJson<{ results: Record<string, number | string> }>('/api/data-protection/retention/run', { method: 'POST' })).results), 'Retention run finished.')}
          >
            Run retention now
          </button>
        }
      />

      {lastRun && (
        <div className="card">
          <div className="card-body text-sm">
            Last run: {Object.entries(lastRun).map(([key, value]) => `${key}: ${value}`).join(' · ') || 'nothing to purge'}
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-header">
          <h3 className="card-title">Retention periods</h3>
        </div>
        <div className="card-table scrollable-x-auto">
          <table className="table align-middle text-sm">
            <thead>
              <tr>
                <th>Data</th>
                <th>Keep for (days)</th>
                <th>Applied</th>
                <th>Last change</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {policies.map((policy) => (
                <tr key={policy.dataType}>
                  <td>
                    <div className="font-medium text-gray-900">{policy.dataType}</div>
                    <div className="text-xs text-gray-600">{policy.description}</div>
                  </td>
                  <td className="w-40">
                    <input
                      className="input input-sm"
                      inputMode="numeric"
                      placeholder="keep"
                      value={drafts[policy.dataType] ?? ''}
                      onChange={(event) => setDrafts((prev) => ({ ...prev, [policy.dataType]: event.target.value.replace(/[^0-9]/g, '') }))}
                    />
                  </td>
                  <td className="text-xs">{policy.automated ? 'Daily, automatically' : 'Not automated yet'}</td>
                  <td className="text-xs text-gray-600">
                    {formatDateTime(policy.updatedAt)} {policy.updatedBy ? `· ${policy.updatedBy}` : ''}
                  </td>
                  <td className="text-end">
                    <button className="btn btn-xs btn-light" disabled={busy} onClick={() => void save(policy)}>Save</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <h3 className="card-title">Patient erasure request</h3>
        </div>
        <div className="card-body grid gap-3 max-w-2xl">
          <div className="text-xs text-gray-600">
            Erasure removes the patient's name, number, email, date of birth and address and deletes their IVR transcripts.
            Appointment and billing rows stay, unnamed, because the hospital may be required to keep them. This cannot be undone.
          </div>
          <div className="flex gap-2">
            <input className="input" placeholder="Patient code (e.g. PAT-…)" value={lookupCode} onChange={(event) => setLookupCode(event.target.value)} />
            <button className="btn btn-light" disabled={busy || !lookupCode.trim()} onClick={() => void findPatient()}>Find</button>
          </div>
          {patient && (
            <div className="grid gap-3 rounded-lg border border-gray-200 p-3">
              <div className="text-sm">
                <span className="font-semibold">{patient.fullName}</span> · {patient.patientCode}
              </div>
              <div className="flex gap-2">
                <input className="input" placeholder="Reason / how the request was received" value={reason} onChange={(event) => setReason(event.target.value)} />
                <button
                  className="btn btn-light"
                  disabled={busy || reason.trim().length < 3}
                  onClick={() => void act(() => authJson(`/api/data-protection/patients/${patient.patientId}/erasure-request`, { method: 'POST', body: JSON.stringify({ reason }) }), 'Erasure request recorded.')}
                >
                  Record request
                </button>
              </div>
              <div className="flex gap-2">
                <input className="input" placeholder="Type the patient code to confirm" value={confirmCode} onChange={(event) => setConfirmCode(event.target.value)} />
                <button
                  className="btn btn-danger"
                  disabled={busy || confirmCode.trim().toUpperCase() !== patient.patientCode.toUpperCase()}
                  onClick={() =>
                    void act(async () => {
                      const result = await authJson<{ transcriptsDeleted: number }>(`/api/data-protection/patients/${patient.patientId}/erase`, {
                        method: 'POST',
                        body: JSON.stringify({ confirmPatientCode: confirmCode })
                      });
                      setPatient(null);
                      setConfirmCode('');
                      setToast({ kind: 'success', text: `Patient erased; ${result.transcriptsDeleted} transcript lines deleted.` });
                    }, 'Patient erased.')
                  }
                >
                  Erase patient
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
      <IvrToast toast={toast} />
    </div>
  );
};

export { DataProtectionPage };
