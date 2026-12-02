import { useCallback, useEffect, useState } from 'react';
import { useAuthContext } from '@/auth';
import { EmptyRow, formatDateTime, getErrorText, IvrPageHeader, IvrStatCard, IvrToast, useToast } from './admin';
import {
  BankCard,
  BankCustomer,
  BankCustomerDetail,
  BankServiceRequest,
  BankServiceRequestStatus,
  CardBlockReason,
  CbsHealth,
  blockBankCard,
  fetchBankCustomer,
  fetchBankServiceRequests,
  fetchCbsHealth,
  formatRupees,
  searchBankCustomers,
  updateBankServiceRequest
} from './bankingApi';

type Toast = { kind: 'success' | 'danger'; text: string } | null;

const REQUEST_STATUSES: Array<BankServiceRequestStatus | ''> = ['', 'open', 'in_progress', 'completed', 'rejected'];
const BLOCK_REASONS: CardBlockReason[] = ['lost', 'stolen', 'damaged', 'suspected_fraud', 'other'];

const label = (value: string) => value.replace(/_/g, ' ');

const requestTone = (status: string) =>
  status === 'completed' ? 'badge-success' : status === 'rejected' ? 'badge-danger' : status === 'in_progress' ? 'badge-primary' : 'badge-warning';

function requestSummary(request: BankServiceRequest): string {
  const details = request.details || {};
  if (request.kind === 'cheque_book' && details.leaves) return `${details.leaves} leaves`;
  if (request.kind === 'statement' && details.fromDate) return `${details.fromDate} to ${details.toDate}`;
  return '';
}

/**
 * Bank workspace: customer lookup (masked accounts, cards, loans, requests),
 * card blocking, and the queue of service requests the IVR raises. Data is
 * read live from the core banking system through the backend's CBS adapter.
 */
const BankingWorkspacePage = () => {
  const { hasPermission } = useAuthContext();
  const canBlock = hasPermission('bank_cards:manage');
  const canSeeQueue = hasPermission('bank_service_requests:read');
  const canWorkQueue = hasPermission('bank_service_requests:write');

  const [health, setHealth] = useState<CbsHealth | null>(null);
  const [search, setSearch] = useState('');
  const [customers, setCustomers] = useState<BankCustomer[]>([]);
  const [detail, setDetail] = useState<BankCustomerDetail | null>(null);
  const [queue, setQueue] = useState<BankServiceRequest[]>([]);
  const [queueStatus, setQueueStatus] = useState<BankServiceRequestStatus | ''>('open');
  const [blocking, setBlocking] = useState<{ card: BankCard; reason: CardBlockReason } | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<Toast>(null);
  useToast(toast, () => setToast(null));

  const fail = (error: unknown) => setToast({ kind: 'danger', text: getErrorText(error) });

  const runSearch = useCallback(async (text: string) => {
    setBusy(true);
    try {
      setCustomers(await searchBankCustomers(text));
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }, []);

  const loadQueue = useCallback(async () => {
    if (!canSeeQueue) return;
    try {
      setQueue(await fetchBankServiceRequests(queueStatus));
    } catch (error) {
      fail(error);
    }
  }, [canSeeQueue, queueStatus]);

  const openCustomer = async (customerId: string) => {
    setBusy(true);
    try {
      setDetail(await fetchBankCustomer(customerId));
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void runSearch('');
    void fetchCbsHealth().then(setHealth).catch(() => setHealth(null));
  }, [runSearch]);

  useEffect(() => {
    void loadQueue();
  }, [loadQueue]);

  const confirmBlock = async () => {
    if (!blocking || !detail) return;
    setBusy(true);
    try {
      const result = await blockBankCard(blocking.card.cardId, blocking.reason);
      setToast({
        kind: 'success',
        text: result.alreadyBlocked
          ? `Card ending ${result.last4} was already blocked (${result.blockReference}).`
          : `Card ending ${result.last4} blocked. Reference ${result.blockReference}.`
      });
      setBlocking(null);
      setDetail(await fetchBankCustomer(detail.customer.customerId));
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  const setRequestStatus = async (request: BankServiceRequest, status: Exclude<BankServiceRequestStatus, 'open'>) => {
    setBusy(true);
    try {
      await updateBankServiceRequest(request.requestId, status);
      setToast({ kind: 'success', text: `${request.reference} marked ${label(status)}.` });
      await loadQueue();
      if (detail && detail.customer.customerId.toLowerCase() === request.customerId.toLowerCase()) {
        setDetail(await fetchBankCustomer(detail.customer.customerId));
      }
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  const openRequests = queueStatus === 'open' ? queue.length : queue.filter((item) => item.status === 'open').length;

  return (
    <div className="container-fluid grid gap-5">
      <IvrPageHeader
        title="Bank Workspace"
        description="Customers, cards and the service requests the Banking IVR raises. Read live from the core banking system."
        actions={
          <button className="btn btn-light" disabled={busy} onClick={() => void Promise.all([runSearch(search), loadQueue()])}>
            Reload
          </button>
        }
      />

      <div className="grid gap-4 md:grid-cols-3">
        <IvrStatCard
          label="Core banking system"
          value={health ? (health.ok ? 'Connected' : 'Not reachable') : '-'}
          meta={health ? `${health.provider === 'mock' ? 'Mock bank' : 'Bank CBS (http)'} · ${health.detail || `${health.latencyMs} ms`}` : undefined}
          tone={health?.ok === false ? 'rose' : health?.provider === 'mock' ? 'amber' : 'teal'}
        />
        <IvrStatCard label="Customers found" value={customers.length} tone="blue" />
        {canSeeQueue && <IvrStatCard label="Open service requests" value={openRequests} tone={openRequests ? 'amber' : 'teal'} />}
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(320px,1fr)_2fr]">
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Customers</h3>
          </div>
          <div className="card-body grid gap-3">
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void runSearch(search);
              }}
            >
              <input
                className="input"
                placeholder="Name, customer ID or mobile digits"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              <button className="btn btn-primary" disabled={busy} type="submit">
                Search
              </button>
            </form>
            <div className="grid gap-2">
              {customers.length === 0 && <div className="text-sm text-gray-600 py-4 text-center">{busy ? 'Loading…' : 'No customers found.'}</div>}
              {customers.map((customer) => (
                <button
                  key={customer.customerId}
                  type="button"
                  onClick={() => void openCustomer(customer.customerId)}
                  className={`text-start rounded-lg border p-3 hover:border-primary ${
                    detail?.customer.customerId === customer.customerId ? 'border-primary bg-primary-light' : 'border-gray-200'
                  }`}
                >
                  <div className="flex justify-between gap-2">
                    <span className="font-semibold text-gray-900">{customer.fullName}</span>
                    <span className="text-xs text-gray-600">{customer.customerCode}</span>
                  </div>
                  <div className="text-xs text-gray-600 mt-1">
                    {customer.phoneMasked} · {customer.branchName || '-'} · {label(customer.segment || '')}
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title">{detail ? detail.customer.fullName : 'Customer detail'}</h3>
            {detail && (
              <span className={`badge badge-sm badge-outline ${detail.customer.status === 'active' ? 'badge-success' : 'badge-danger'}`}>
                {detail.customer.status}
              </span>
            )}
          </div>
          {!detail ? (
            <div className="card-body text-sm text-gray-600">Select a customer to see accounts, cards, loans and requests.</div>
          ) : (
            <div className="card-body grid gap-5">
              <div className="text-sm text-gray-700">
                {detail.customer.customerCode} · {detail.customer.phoneMasked} · {detail.customer.branchName || '-'}
              </div>

              <section>
                <h4 className="text-sm font-semibold text-gray-900 mb-2">Accounts</h4>
                <table className="table align-middle text-sm">
                  <thead>
                    <tr>
                      <th>Account</th>
                      <th>Type</th>
                      <th className="text-end">Available</th>
                      <th className="text-end">Ledger</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.accounts.length === 0 && <EmptyRow colSpan={5} text="No accounts." />}
                    {detail.accounts.map((account) => (
                      <tr key={account.accountId}>
                        <td className="font-mono text-xs">{account.maskedNumber}</td>
                        <td>{label(account.accountType)}</td>
                        <td className="text-end">{formatRupees(account.availableBalance)}</td>
                        <td className="text-end">{formatRupees(account.ledgerBalance)}</td>
                        <td>{account.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>

              <section>
                <h4 className="text-sm font-semibold text-gray-900 mb-2">Cards</h4>
                <table className="table align-middle text-sm">
                  <thead>
                    <tr>
                      <th>Card</th>
                      <th>Type</th>
                      <th>Linked account</th>
                      <th>Status</th>
                      {canBlock && <th />}
                    </tr>
                  </thead>
                  <tbody>
                    {detail.cards.length === 0 && <EmptyRow colSpan={canBlock ? 5 : 4} text="No cards." />}
                    {detail.cards.map((card) => (
                      <tr key={card.cardId}>
                        <td className="font-mono text-xs">•••• {card.last4}</td>
                        <td>
                          {card.cardType} {card.network ? `· ${card.network}` : ''}
                        </td>
                        <td className="font-mono text-xs">{card.linkedAccountLast4 ? `•••• ${card.linkedAccountLast4}` : '-'}</td>
                        <td>
                          <span className={`badge badge-sm badge-outline ${card.status === 'active' ? 'badge-success' : 'badge-danger'}`}>{card.status}</span>
                          {card.blockReference && <div className="text-xs text-gray-600 mt-1">{card.blockReference}</div>}
                        </td>
                        {canBlock && (
                          <td className="text-end">
                            {card.status === 'active' && (
                              <button className="btn btn-xs btn-danger" disabled={busy} onClick={() => setBlocking({ card, reason: 'lost' })}>
                                Block
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {blocking && (
                  <div className="mt-3 rounded-lg border border-danger/40 bg-danger/5 p-4 grid gap-3">
                    <div className="text-sm text-gray-900">
                      Permanently block the <b>{blocking.card.cardType} card ending {blocking.card.last4}</b>? This cannot be undone; the customer
                      will need a replacement card.
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        className="select select-sm w-48"
                        value={blocking.reason}
                        onChange={(event) => setBlocking({ ...blocking, reason: event.target.value as CardBlockReason })}
                      >
                        {BLOCK_REASONS.map((reason) => (
                          <option key={reason} value={reason}>
                            {label(reason)}
                          </option>
                        ))}
                      </select>
                      <button className="btn btn-sm btn-danger" disabled={busy} onClick={() => void confirmBlock()}>
                        Block card
                      </button>
                      <button className="btn btn-sm btn-light" disabled={busy} onClick={() => setBlocking(null)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </section>

              {detail.loans.length > 0 && (
                <section>
                  <h4 className="text-sm font-semibold text-gray-900 mb-2">Loans</h4>
                  <table className="table align-middle text-sm">
                    <thead>
                      <tr>
                        <th>Loan</th>
                        <th>Type</th>
                        <th className="text-end">Outstanding</th>
                        <th className="text-end">EMI</th>
                        <th>Next EMI</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.loans.map((loan) => (
                        <tr key={loan.loanId}>
                          <td className="font-mono text-xs">•••• {loan.last4}</td>
                          <td>{label(loan.loanType)}</td>
                          <td className="text-end">{formatRupees(loan.outstandingAmount)}</td>
                          <td className="text-end">{formatRupees(loan.emiAmount)}</td>
                          <td>{loan.nextEmiDate || '-'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              )}

              <section>
                <h4 className="text-sm font-semibold text-gray-900 mb-2">Service requests</h4>
                <table className="table align-middle text-sm">
                  <thead>
                    <tr>
                      <th>Reference</th>
                      <th>Request</th>
                      <th>Status</th>
                      <th>Raised</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.requests.length === 0 && <EmptyRow colSpan={4} text="No service requests." />}
                    {detail.requests.map((request) => (
                      <tr key={request.requestId}>
                        <td className="font-mono text-xs">{request.reference}</td>
                        <td>
                          {label(request.kind)} {request.accountLast4 ? `· •••• ${request.accountLast4}` : ''}
                          <div className="text-xs text-gray-600">{requestSummary(request)}</div>
                        </td>
                        <td>
                          <span className={`badge badge-sm badge-outline ${requestTone(request.status)}`}>{label(request.status)}</span>
                        </td>
                        <td className="text-xs">
                          {formatDateTime(request.createdAt)} · {request.channel}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            </div>
          )}
        </div>
      </div>

      {canSeeQueue && (
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Service request queue</h3>
            <select
              className="select select-sm w-44"
              value={queueStatus}
              onChange={(event) => setQueueStatus(event.target.value as BankServiceRequestStatus | '')}
            >
              {REQUEST_STATUSES.map((value) => (
                <option key={value} value={value}>
                  {value ? label(value) : 'All statuses'}
                </option>
              ))}
            </select>
          </div>
          <div className="card-table scrollable-x-auto">
            <table className="table align-middle text-sm">
              <thead>
                <tr>
                  <th>Reference</th>
                  <th>Request</th>
                  <th>Channel</th>
                  <th>Raised</th>
                  <th>Status</th>
                  {canWorkQueue && <th className="text-end">Action</th>}
                </tr>
              </thead>
              <tbody>
                {queue.length === 0 && <EmptyRow colSpan={canWorkQueue ? 6 : 5} text="No service requests." />}
                {queue.map((request) => (
                  <tr key={request.requestId}>
                    <td className="font-mono text-xs">
                      <button type="button" className="hover:text-primary" onClick={() => void openCustomer(request.customerId)}>
                        {request.reference}
                      </button>
                    </td>
                    <td>
                      {label(request.kind)} {request.accountLast4 ? `· •••• ${request.accountLast4}` : ''}
                      <div className="text-xs text-gray-600">{requestSummary(request)}</div>
                    </td>
                    <td>{request.channel}</td>
                    <td className="text-xs">{formatDateTime(request.createdAt)}</td>
                    <td>
                      <span className={`badge badge-sm badge-outline ${requestTone(request.status)}`}>{label(request.status)}</span>
                    </td>
                    {canWorkQueue && (
                      <td className="text-end whitespace-nowrap">
                        {request.status === 'open' && (
                          <button className="btn btn-xs btn-light me-1" disabled={busy} onClick={() => void setRequestStatus(request, 'in_progress')}>
                            Start
                          </button>
                        )}
                        {(request.status === 'open' || request.status === 'in_progress') && (
                          <>
                            <button className="btn btn-xs btn-success me-1" disabled={busy} onClick={() => void setRequestStatus(request, 'completed')}>
                              Complete
                            </button>
                            <button className="btn btn-xs btn-light" disabled={busy} onClick={() => void setRequestStatus(request, 'rejected')}>
                              Reject
                            </button>
                          </>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <IvrToast toast={toast} />
    </div>
  );
};

export { BankingWorkspacePage };
