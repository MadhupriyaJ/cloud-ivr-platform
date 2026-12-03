import { useCallback, useEffect, useState } from 'react';
import { EmptyRow, formatDateTime, getErrorText, IvrPageHeader, IvrToast, useToast } from './admin';
import {
  AuthType,
  ConnectionTest,
  fetchIntegrations,
  IntegrationSummary,
  resetIntegration,
  saveIntegration,
  SaveIntegrationPayload,
  testIntegration
} from './integrationsApi';

type Toast = { kind: 'success' | 'danger'; text: string } | null;

/** What the client's own system is called in each industry. */
function systemName(industry: string | null): string {
  if (industry === 'healthcare') return 'Hospital management system (HMS)';
  if (industry === 'banking') return 'Core banking system (CBS)';
  return 'Client system';
}

/** Built-in data per industry: the platform's hospital tables, or the demo bank. */
function builtinName(industry: string | null): string {
  if (industry === 'healthcare') return "This platform's hospital tables";
  if (industry === 'banking') return 'Demo bank (mock data)';
  return 'Built-in data';
}

function connectionText(item: IntegrationSummary): string {
  if (item.source === 'default') return 'Deployment default (.env, else built-in)';
  if (item.provider === 'builtin') return builtinName(item.industry);
  return item.baseUrl ?? '-';
}

const AUTH_LABELS: Record<AuthType, string> = { api_key: 'API key', bearer: 'Bearer token', oauth2: 'OAuth2 client credentials' };

type SecretName = 'apiKey' | 'bearerToken' | 'clientSecret';

type Form = {
  provider: 'http' | 'builtin';
  baseUrl: string;
  authType: AuthType;
  apiKeyHeader: string;
  tokenUrl: string;
  clientId: string;
  scope: string;
  timeoutMs: string;
  retries: string;
  /** Typed secrets ('' = keep the stored one) and which stored secrets to remove. */
  secrets: Record<SecretName, string>;
  clear: Record<SecretName, boolean>;
};

const formFor = (item: IntegrationSummary): Form => ({
  provider: item.source === 'domain' && item.provider ? item.provider : 'http',
  baseUrl: item.baseUrl ?? '',
  authType: item.authType ?? 'api_key',
  apiKeyHeader: item.apiKeyHeader ?? 'X-Api-Key',
  tokenUrl: item.tokenUrl ?? '',
  clientId: item.clientId ?? '',
  scope: item.scope ?? '',
  timeoutMs: item.timeoutMs ? String(item.timeoutMs) : '8000',
  retries: item.retries !== null && item.retries !== undefined ? String(item.retries) : '2',
  secrets: { apiKey: '', bearerToken: '', clientSecret: '' },
  clear: { apiKey: false, bearerToken: false, clientSecret: false }
});

/** Only what the admin changed or the provider needs; secrets left blank keep their stored value. */
function payloadFor(form: Form): SaveIntegrationPayload {
  if (form.provider === 'builtin') return { provider: 'builtin' };
  const secret = (name: SecretName) => (form.clear[name] ? '' : form.secrets[name].trim() || undefined);
  return {
    provider: 'http',
    baseUrl: form.baseUrl.trim(),
    authType: form.authType,
    apiKeyHeader: form.authType === 'api_key' ? form.apiKeyHeader.trim() || undefined : undefined,
    tokenUrl: form.authType === 'oauth2' ? form.tokenUrl.trim() || undefined : undefined,
    clientId: form.authType === 'oauth2' ? form.clientId.trim() || undefined : undefined,
    scope: form.authType === 'oauth2' ? form.scope.trim() || undefined : undefined,
    timeoutMs: Number(form.timeoutMs) || undefined,
    retries: form.retries === '' ? undefined : Number(form.retries),
    apiKey: secret('apiKey'),
    bearerToken: secret('bearerToken'),
    clientSecret: secret('clientSecret')
  };
}

/**
 * Super admin: how each domain reaches its client's own system. A hospital's
 * HMS, a bank's core banking system, or this platform's built-in data. One
 * domain's setting never affects another domain.
 */
const IntegrationsPage = () => {
  const [items, setItems] = useState<IntegrationSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<Toast>(null);
  const [editing, setEditing] = useState<IntegrationSummary | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [tests, setTests] = useState<Record<string, ConnectionTest>>({});

  useToast(toast, () => setToast(null));

  const load = useCallback(async () => {
    setBusy(true);
    try {
      setItems(await fetchIntegrations());
    } catch (error) {
      setToast({ kind: 'danger', text: `Failed to load connections: ${getErrorText(error)}` });
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (action: () => Promise<void>, success?: string) => {
    setBusy(true);
    try {
      await action();
      if (success) setToast({ kind: 'success', text: success });
    } catch (error) {
      setToast({ kind: 'danger', text: getErrorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const edit = (item: IntegrationSummary) => {
    setEditing(item);
    setForm(formFor(item));
  };

  const save = () =>
    run(async () => {
      if (!editing || !form) return;
      const saved = await saveIntegration(editing.domainId, payloadFor(form));
      setEditing(saved);
      setForm(formFor(saved));
      await load();
    }, 'Connection saved. Calls to this domain use it from now on.');

  const test = (item: IntegrationSummary) =>
    run(async () => {
      const result = await testIntegration(item.domainId);
      setTests((prev) => ({ ...prev, [item.domainId]: result }));
      setToast({ kind: result.ok ? 'success' : 'danger', text: result.ok ? `Connected (${result.provider}, ${result.latencyMs} ms).` : `Not reachable: ${result.detail ?? result.provider}` });
    });

  const reset = (item: IntegrationSummary) => {
    if (!window.confirm(`Use the deployment default for ${item.displayName}? Its own connection settings and secrets are deleted.`)) return;
    void run(async () => {
      await resetIntegration(item.domainId);
      if (editing?.domainId === item.domainId) {
        setEditing(null);
        setForm(null);
      }
      await load();
    }, 'Back to the deployment default.');
  };

  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
  const setSecret = (name: SecretName, value: string) => setForm((prev) => (prev ? { ...prev, secrets: { ...prev.secrets, [name]: value } } : prev));
  const setClear = (name: SecretName, value: boolean) => setForm((prev) => (prev ? { ...prev, clear: { ...prev.clear, [name]: value } } : prev));

  const secretInput = (name: SecretName, label: string, stored: boolean) =>
    form && (
      <div className="grid gap-1.5">
        <label className="text-sm font-medium text-gray-800">{label}</label>
        <input
          className="input"
          type="password"
          autoComplete="new-password"
          value={form.secrets[name]}
          disabled={form.clear[name]}
          placeholder={stored ? 'unchanged' : 'not set'}
          onChange={(event) => setSecret(name, event.target.value)}
        />
        {stored && (
          <label className="checkbox-group">
            <input type="checkbox" checked={form.clear[name]} onChange={(event) => setClear(name, event.target.checked)} />
            <span className="checkbox-label text-xs">Remove the stored value</span>
          </label>
        )}
      </div>
    );

  return (
    <div className="container-fluid grid gap-5">
      <IvrPageHeader
        title="Integrations"
        description="How each domain reaches its client's own system: a hospital's HMS, a bank's core banking system. Each domain is separate."
        actions={
          <button className="btn btn-light" onClick={() => void load()} disabled={busy}>
            Reload
          </button>
        }
      />

      <div className="card">
        <div className="card-body grid gap-2 text-sm text-gray-700">
          <div>
            <b>Built-in data</b>: the hospital tables of this platform (kept separate per hospital domain), or the demo bank (mock data shared by
            every bank domain; never a real bank's data).
          </div>
          <div>
            <b>Deployment default</b>: a domain without its own setting uses <code>HMS_*</code> / <code>CBS_*</code> from the backend's .env, and
            the built-in data when those are not set.
          </div>
          <div>
            <b>Client system over HTTPS</b>: the client's HMS or core banking API, speaking the contract in docs/HMS_INTEGRATION.md or
            docs/CBS_INTEGRATION.md. Secrets are stored encrypted and never shown again.
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <h3 className="card-title">Domains ({items.length})</h3>
        </div>
        <div className="card-table scrollable-x-auto">
          <table className="table align-middle text-sm">
            <thead>
              <tr>
                <th>Domain</th>
                <th>System</th>
                <th>Connection</th>
                <th>Secrets</th>
                <th>Updated</th>
                <th className="text-end">Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.length === 0 && <EmptyRow colSpan={6} text={busy ? 'Loading…' : 'No domains.'} />}
              {items.map((item) => {
                const result = tests[item.domainId];
                const secrets = [item.hasApiKey && 'API key', item.hasBearerToken && 'bearer token', item.hasClientSecret && 'client secret'].filter(Boolean);
                return (
                  <tr key={item.domainId}>
                    <td>
                      <div className="font-medium text-gray-900">{item.displayName}</div>
                      <div className="text-xs text-gray-600">{item.organizationName}</div>
                    </td>
                    <td>{systemName(item.industry)}</td>
                    <td>
                      <span className={`badge badge-sm badge-outline me-2 ${item.source === 'domain' ? 'badge-primary' : ''}`}>
                        {item.source === 'domain' ? 'Own' : 'Default'}
                      </span>
                      <span className="text-gray-800 break-all">{connectionText(item)}</span>
                      {item.source === 'domain' && item.provider === 'http' && item.authType && (
                        <div className="text-xs text-gray-600">{AUTH_LABELS[item.authType]}</div>
                      )}
                      {result && (
                        <div className={`text-xs ${result.ok ? 'text-success' : 'text-danger'}`}>
                          {result.ok ? `Reachable · ${result.latencyMs} ms` : `Not reachable${result.detail ? `: ${result.detail}` : ''}`}
                        </div>
                      )}
                    </td>
                    <td className="text-gray-700">{secrets.length ? secrets.join(', ') : '-'}</td>
                    <td>
                      <div>{formatDateTime(item.updatedAt)}</div>
                      {item.updatedBy && <div className="text-xs text-gray-600">{item.updatedBy}</div>}
                    </td>
                    <td className="text-end">
                      <div className="flex justify-end gap-1.5 flex-wrap">
                        <button className="btn btn-xs btn-light" onClick={() => edit(item)} disabled={busy}>
                          Edit
                        </button>
                        <button className="btn btn-xs btn-light" onClick={() => void test(item)} disabled={busy}>
                          Test connection
                        </button>
                        {item.source === 'domain' && (
                          <button className="btn btn-xs btn-danger btn-outline" onClick={() => reset(item)} disabled={busy}>
                            Reset to default
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {editing && form && (
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">
              {editing.displayName}: {systemName(editing.industry)}
            </h3>
          </div>
          <div className="card-body grid gap-4 max-w-3xl">
            <div className="grid gap-1.5">
              <label className="text-sm font-medium text-gray-800">Connection</label>
              <select className="select" value={form.provider} onChange={(event) => set('provider', event.target.value as Form['provider'])}>
                <option value="builtin">Built-in data ({builtinName(editing.industry)})</option>
                <option value="http">Client system over HTTPS</option>
              </select>
            </div>

            {form.provider === 'http' && (
              <>
                <div className="grid gap-1.5">
                  <label className="text-sm font-medium text-gray-800">Base URL</label>
                  <input className="input" value={form.baseUrl} placeholder="https://api.client.example/ivr" onChange={(event) => set('baseUrl', event.target.value)} />
                </div>
                <div className="grid gap-1.5">
                  <label className="text-sm font-medium text-gray-800">Authentication</label>
                  <select className="select" value={form.authType} onChange={(event) => set('authType', event.target.value as AuthType)}>
                    {(Object.keys(AUTH_LABELS) as AuthType[]).map((type) => (
                      <option key={type} value={type}>
                        {AUTH_LABELS[type]}
                      </option>
                    ))}
                  </select>
                </div>

                {form.authType === 'api_key' && (
                  <div className="grid md:grid-cols-2 gap-4">
                    <div className="grid gap-1.5">
                      <label className="text-sm font-medium text-gray-800">API key header</label>
                      <input className="input" value={form.apiKeyHeader} onChange={(event) => set('apiKeyHeader', event.target.value)} />
                    </div>
                    {secretInput('apiKey', 'API key', editing.hasApiKey)}
                  </div>
                )}
                {form.authType === 'bearer' && secretInput('bearerToken', 'Bearer token', editing.hasBearerToken)}
                {form.authType === 'oauth2' && (
                  <div className="grid md:grid-cols-2 gap-4">
                    <div className="grid gap-1.5">
                      <label className="text-sm font-medium text-gray-800">Token URL</label>
                      <input className="input" value={form.tokenUrl} placeholder="https://login.client.example/oauth2/token" onChange={(event) => set('tokenUrl', event.target.value)} />
                    </div>
                    <div className="grid gap-1.5">
                      <label className="text-sm font-medium text-gray-800">Client ID</label>
                      <input className="input" value={form.clientId} onChange={(event) => set('clientId', event.target.value)} />
                    </div>
                    {secretInput('clientSecret', 'Client secret', editing.hasClientSecret)}
                    <div className="grid gap-1.5">
                      <label className="text-sm font-medium text-gray-800">Scope (optional)</label>
                      <input className="input" value={form.scope} onChange={(event) => set('scope', event.target.value)} />
                    </div>
                  </div>
                )}

                <div className="grid md:grid-cols-2 gap-4">
                  <div className="grid gap-1.5">
                    <label className="text-sm font-medium text-gray-800">Timeout (ms)</label>
                    <input className="input" type="number" min={500} max={60000} value={form.timeoutMs} onChange={(event) => set('timeoutMs', event.target.value)} />
                  </div>
                  <div className="grid gap-1.5">
                    <label className="text-sm font-medium text-gray-800">Retries</label>
                    <input className="input" type="number" min={0} max={5} value={form.retries} onChange={(event) => set('retries', event.target.value)} />
                  </div>
                </div>
              </>
            )}

            <div className="flex gap-2 flex-wrap">
              <button className="btn btn-primary" onClick={() => void save()} disabled={busy || (form.provider === 'http' && !form.baseUrl.trim())}>
                Save
              </button>
              <button className="btn btn-light" onClick={() => void test(editing)} disabled={busy}>
                Test connection
              </button>
              {editing.source === 'domain' && (
                <button className="btn btn-danger btn-outline" onClick={() => reset(editing)} disabled={busy}>
                  Reset to default
                </button>
              )}
              <button
                className="btn btn-light"
                onClick={() => {
                  setEditing(null);
                  setForm(null);
                }}
              >
                Close
              </button>
            </div>
            <div className="text-xs text-gray-600">Test connection checks the saved settings: save first after a change.</div>
          </div>
        </div>
      )}

      <IvrToast toast={toast} />
    </div>
  );
};

export { IntegrationsPage };
