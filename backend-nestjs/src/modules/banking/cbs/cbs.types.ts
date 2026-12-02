/**
 * Provider-independent contract between the voice assistant's banking tools
 * and the bank's Core Banking System (CBS).
 *
 * This interface is THE production hook for banking: CBS_PROVIDER=mock uses
 * MockCbsAdapter (demo data in this platform's Bank* tables), CBS_PROVIDER=http
 * uses HttpCbsAdapter against the bank's own API (docs/CBS_INTEGRATION.md).
 * Nothing above this layer knows which one is active.
 *
 * Data minimisation is part of the contract: account and card numbers cross
 * it only as the last 4 digits / a masked form. The full numbers stay in the
 * CBS, so no tool result, transcript or log can ever contain them.
 *
 * Amounts are rupees as decimal numbers with paise (12500.5 = ₹12,500.50),
 * currency 'INR' unless stated.
 */

export type CbsCustomer = {
  customerId: string;
  /** The bank's customer id (CIF), e.g. BNK-1001. Doubles as a verification factor. */
  customerCode: string;
  fullName: string;
  /** Registered mobile, E.164. Internal: tools and staff screens only show it masked. */
  phoneNumber: string;
  status: string;
  segment: string | null;
  branchName: string | null;
};

export type CbsAccount = {
  accountId: string;
  last4: string;
  /** e.g. XXXXXXXX4521 — safe to show staff; never the full number. */
  maskedNumber: string;
  /** savings | current | fixed_deposit | ... */
  accountType: string;
  currency: string;
  availableBalance: number;
  ledgerBalance: number;
  status: string;
};

export type CbsTransaction = {
  transactionId: string;
  accountId: string;
  /** ISO date-time. */
  postedAt: string;
  description: string;
  /** Always positive; `direction` says which way. */
  amount: number;
  direction: 'credit' | 'debit';
  balanceAfter: number | null;
};

export type CbsCard = {
  cardId: string;
  last4: string;
  /** debit | credit */
  cardType: string;
  network: string | null;
  /** active | blocked | expired ... */
  status: string;
  linkedAccountLast4: string | null;
  blockReference: string | null;
};

export type CardBlockReason = 'lost' | 'stolen' | 'damaged' | 'suspected_fraud' | 'other';

export type CbsCardBlock = {
  cardId: string;
  last4: string;
  status: 'blocked';
  blockReference: string;
  /** The card was already blocked before this request (same reference returned). */
  alreadyBlocked: boolean;
};

export type ServiceRequestKind = 'cheque_book' | 'statement' | 'card_replacement' | 'other';
export type ServiceRequestStatus = 'open' | 'in_progress' | 'completed' | 'rejected';

export type CbsServiceRequest = {
  requestId: string;
  /** Short reference the caller can quote, e.g. SR-7Q4K2M. */
  reference: string;
  customerId: string;
  kind: ServiceRequestKind;
  status: ServiceRequestStatus;
  accountLast4: string | null;
  /** Kind-specific details, e.g. { leaves: 25 } or { fromDate, toDate }. */
  details: Record<string, unknown>;
  channel: string;
  createdAt: string;
  updatedAt: string;
};

export type CbsLoan = {
  loanId: string;
  last4: string;
  loanType: string;
  outstandingAmount: number;
  emiAmount: number;
  /** YYYY-MM-DD */
  nextEmiDate: string | null;
  status: string;
};

/** Second factor the caller gives besides the registered mobile; the CBS decides if it matches. */
export type VerificationFactor = { dateOfBirth?: string; cardLast4?: string; customerCode?: string };

export type CbsVerification =
  | { verified: true; customer: CbsCustomer }
  | { verified: false; reason: 'not_found' | 'mismatch' | 'customer_blocked' };

/** Bank facts the assistant may say on any call (no personal data). */
export type CbsBankProfile = {
  products: string[];
  branches: Array<{ name: string; city: string; hours: string }>;
  helpline: string | null;
};

export type CbsHealth = { provider: string; ok: boolean; latencyMs: number; detail?: string };

export interface CbsAdapter {
  readonly provider: string;

  /* Caller identity */
  findCustomersByPhone(phone: string): Promise<CbsCustomer[]>;
  getCustomer(customerId: string): Promise<CbsCustomer | null>;
  /** Registered mobile + one factor. Each failed attempt counts towards the IVR's lockout. */
  verifyCustomer(phone: string, factor: VerificationFactor): Promise<CbsVerification>;

  /* Read */
  listAccounts(customerId: string): Promise<CbsAccount[]>;
  getRecentTransactions(accountId: string, limit: number): Promise<CbsTransaction[]>;
  listCards(customerId: string): Promise<CbsCard[]>;
  listServiceRequests(customerId: string): Promise<CbsServiceRequest[]>;
  listLoans(customerId: string): Promise<CbsLoan[]>;
  getBankProfile(): Promise<CbsBankProfile>;

  /* Write: `idempotencyKey` makes a repeated or retried request the same request */
  /** Permanent block (hotlisting). Blocking an already blocked card returns its existing reference. */
  blockCard(cardId: string, reason: CardBlockReason, idempotencyKey: string): Promise<CbsCardBlock>;
  createServiceRequest(input: {
    customerId: string;
    kind: ServiceRequestKind;
    accountId?: string;
    details: Record<string, unknown>;
    idempotencyKey: string;
  }): Promise<CbsServiceRequest>;

  /* Staff (bank workspace) */
  searchCustomers(query: string, limit: number): Promise<CbsCustomer[]>;
  listAllServiceRequests(filter: { status?: ServiceRequestStatus; limit: number }): Promise<CbsServiceRequest[]>;
  updateServiceRequestStatus(requestId: string, status: ServiceRequestStatus): Promise<CbsServiceRequest>;

  health(): Promise<CbsHealth>;
}

export const CBS_ADAPTER = Symbol('CBS_ADAPTER');

export type CbsErrorKind = 'unavailable' | 'auth' | 'not_found' | 'conflict' | 'invalid_request' | 'bad_response';

/** Error from a CBS call, already mapped to what the assistant can say. */
export class CbsError extends Error {
  constructor(
    readonly kind: CbsErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }

  /** Safe for the voice assistant to act on (no internal details). */
  toToolMessage(): string {
    switch (this.kind) {
      case 'conflict':
        return 'The bank system did not accept this because of the current state of the account or card. Offer a staff member.';
      case 'not_found':
        return 'The bank system has no such record.';
      case 'invalid_request':
        return 'The request was not accepted by the bank system; check the details with the caller.';
      default:
        return 'The bank system is not reachable right now. Apologise and offer a staff member.';
    }
  }
}

export const SERVICE_REQUEST_STATUSES: readonly ServiceRequestStatus[] = ['open', 'in_progress', 'completed', 'rejected'];

/** "XXXXXXXX4521" from a full number; used where a CBS hands over full numbers. */
export function maskAccountNumber(value: string): { last4: string; masked: string } {
  const digits = String(value || '').replace(/\s/g, '');
  const last4 = digits.slice(-4);
  return { last4, masked: `${'X'.repeat(Math.max(4, digits.length - 4))}${last4}` };
}
