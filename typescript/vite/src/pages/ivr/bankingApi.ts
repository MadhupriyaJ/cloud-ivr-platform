import { authJson } from '@/auth';

/**
 * Bank workspace API (/api/banking). The backend reads the bank's core
 * banking system live through its CBS adapter: account and card numbers
 * arrive as last-4 digits / masked only, and the mobile number masked.
 */

export type BankCustomer = {
  customerId: string;
  customerCode: string;
  fullName: string;
  phoneMasked: string;
  status: string;
  segment: string | null;
  branchName: string | null;
};

export type BankAccount = {
  accountId: string;
  last4: string;
  maskedNumber: string;
  accountType: string;
  currency: string;
  availableBalance: number;
  ledgerBalance: number;
  status: string;
};

export type BankCard = {
  cardId: string;
  last4: string;
  cardType: string;
  network: string | null;
  status: string;
  linkedAccountLast4: string | null;
  blockReference: string | null;
};

export type BankServiceRequestStatus = 'open' | 'in_progress' | 'completed' | 'rejected';

export type BankServiceRequest = {
  requestId: string;
  reference: string;
  customerId: string;
  kind: string;
  status: BankServiceRequestStatus;
  accountLast4: string | null;
  details: Record<string, unknown>;
  channel: string;
  createdAt: string;
  updatedAt: string;
};

export type BankLoan = {
  loanId: string;
  last4: string;
  loanType: string;
  outstandingAmount: number;
  emiAmount: number;
  nextEmiDate: string | null;
  status: string;
};

export type BankCustomerDetail = {
  customer: BankCustomer;
  accounts: BankAccount[];
  cards: BankCard[];
  requests: BankServiceRequest[];
  loans: BankLoan[];
};

export type CardBlockReason = 'lost' | 'stolen' | 'damaged' | 'suspected_fraud' | 'other';

export type CbsHealth = { provider: string; ok: boolean; latencyMs: number; detail?: string };

export const searchBankCustomers = (search: string) =>
  authJson<{ items: BankCustomer[] }>(`/api/banking/customers?search=${encodeURIComponent(search)}`).then((body) => body.items);

export const fetchBankCustomer = (customerId: string) =>
  authJson<BankCustomerDetail>(`/api/banking/customers/${encodeURIComponent(customerId)}`);

export const fetchBankServiceRequests = (status?: BankServiceRequestStatus | '') =>
  authJson<{ items: BankServiceRequest[] }>(`/api/banking/service-requests?limit=200${status ? `&status=${status}` : ''}`).then((body) => body.items);

export const updateBankServiceRequest = (requestId: string, status: Exclude<BankServiceRequestStatus, 'open'>) =>
  authJson<BankServiceRequest>(`/api/banking/service-requests/${encodeURIComponent(requestId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ status })
  });

export const blockBankCard = (cardId: string, reason: CardBlockReason) =>
  authJson<{ cardId: string; last4: string; blockReference: string; alreadyBlocked: boolean }>(
    `/api/banking/cards/${encodeURIComponent(cardId)}/block`,
    { method: 'POST', body: JSON.stringify({ reason }) }
  );

export const fetchCbsHealth = () => authJson<CbsHealth>('/api/banking/health');

/** ₹1,25,400.00 */
export function formatRupees(amount: number): string {
  return `₹${Number(amount).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
