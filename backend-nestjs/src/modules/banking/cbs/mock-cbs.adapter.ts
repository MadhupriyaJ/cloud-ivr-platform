import { Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import type { Repository } from 'typeorm';
import { phoneLast10 } from '../../../common/phone';
import {
  CardBlockReason,
  CbsAccount,
  CbsAdapter,
  CbsBankProfile,
  CbsCard,
  CbsCardBlock,
  CbsCustomer,
  CbsError,
  CbsHealth,
  CbsLoan,
  CbsServiceRequest,
  CbsTransaction,
  CbsVerification,
  ServiceRequestKind,
  ServiceRequestStatus,
  VerificationFactor,
  maskAccountNumber,
} from './cbs.types';
import {
  BankAccountEntity,
  BankCardEntity,
  BankCustomerEntity,
  BankLoanEntity,
  BankServiceRequestEntity,
  BankTransactionEntity,
} from './mock-bank.entities';
import {
  MOCK_BANK_PROFILE,
  SEED_ACCOUNTS,
  SEED_CARDS,
  SEED_CUSTOMERS,
  SEED_LOANS,
  SEED_SERVICE_REQUESTS,
  SEED_TRANSACTIONS,
} from './mock-bank-seed';

/**
 * CBS_PROVIDER=mock (default): a stand-in core banking system for demos and
 * tests, backed by the Bank* tables of 013_banking_mock.sql. Until that
 * migration has run, the same seed data is served from memory (changes then
 * last until restart), so the IVR Test works on a fresh database.
 *
 * The mock bank is a handful of rows, so each operation reads the table and
 * filters in code: one code path for both stores, nothing to keep in sync.
 */

export type MockBankRepositories = {
  customers: Repository<BankCustomerEntity>;
  accounts: Repository<BankAccountEntity>;
  transactions: Repository<BankTransactionEntity>;
  cards: Repository<BankCardEntity>;
  requests: Repository<BankServiceRequestEntity>;
  loans: Repository<BankLoanEntity>;
};

type Tables = {
  customers: BankCustomerEntity[];
  accounts: BankAccountEntity[];
  transactions: BankTransactionEntity[];
  cards: BankCardEntity[];
  requests: BankServiceRequestEntity[];
  loans: BankLoanEntity[];
};

interface BankStore {
  readonly kind: 'database' | 'memory';
  read<K extends keyof Tables>(table: K): Promise<Tables[K]>;
  saveCard(row: BankCardEntity): Promise<void>;
  saveRequest(row: BankServiceRequestEntity): Promise<void>;
}

class MemoryBankStore implements BankStore {
  readonly kind = 'memory' as const;
  private readonly tables: Tables = {
    customers: SEED_CUSTOMERS.map((row) => ({ ...row, email: row.email })),
    accounts: SEED_ACCOUNTS.map((row) => ({ ...row })),
    transactions: SEED_TRANSACTIONS.map((row) => ({ ...row, postedAt: new Date(row.postedAt) })),
    cards: SEED_CARDS.map((row) => ({ ...row, blockedAt: row.blockedAt ? new Date(row.blockedAt) : null })),
    requests: SEED_SERVICE_REQUESTS.map((row) => ({
      ...row,
      idempotencyKey: null,
      createdAt: new Date(row.createdAt),
      updatedAt: new Date(row.createdAt),
    })),
    loans: SEED_LOANS.map((row) => ({ ...row })),
  };

  async read<K extends keyof Tables>(table: K): Promise<Tables[K]> {
    return this.tables[table];
  }

  async saveCard(row: BankCardEntity): Promise<void> {
    const index = this.tables.cards.findIndex((card) => sameId(card.cardId, row.cardId));
    if (index >= 0) this.tables.cards[index] = row;
  }

  async saveRequest(row: BankServiceRequestEntity): Promise<void> {
    const index = this.tables.requests.findIndex((request) => sameId(request.requestId, row.requestId));
    if (index >= 0) this.tables.requests[index] = row;
    else this.tables.requests.push(row);
  }
}

class DatabaseBankStore implements BankStore {
  readonly kind = 'database' as const;
  constructor(private readonly repos: MockBankRepositories) {}

  read<K extends keyof Tables>(table: K): Promise<Tables[K]> {
    return (this.repos[table] as Repository<any>).find() as Promise<Tables[K]>;
  }

  async saveCard(row: BankCardEntity): Promise<void> {
    await this.repos.cards.save(row);
  }

  async saveRequest(row: BankServiceRequestEntity): Promise<void> {
    await this.repos.requests.save(row);
  }
}

export class MockCbsAdapter implements CbsAdapter {
  readonly provider = 'mock';
  private readonly logger = new Logger(MockCbsAdapter.name);
  private store: BankStore | null = null;

  constructor(private readonly repos: MockBankRepositories | null = null) {}

  /** Database when the Bank* tables answer; memory otherwise (logged once). */
  private async data(): Promise<BankStore> {
    if (this.store) return this.store;
    if (this.repos) {
      try {
        await this.repos.customers.count();
        this.store = new DatabaseBankStore(this.repos);
        return this.store;
      } catch (error) {
        this.logger.warn(
          `Mock bank tables are not available (${(error as Error).message.slice(0, 120)}); serving the demo bank from memory. ` +
            'Run database/mssql/013_banking_mock.sql to keep changes.',
        );
      }
    }
    this.store = new MemoryBankStore();
    return this.store;
  }

  /* ───────────────────────────── identity ───────────────────────────── */

  async findCustomersByPhone(phone: string): Promise<CbsCustomer[]> {
    const last10 = phoneLast10(phone);
    if (last10.length < 10) return [];
    const customers = await (await this.data()).read('customers');
    return customers.filter((row) => phoneLast10(row.phoneNumber) === last10).map(toCustomer);
  }

  async getCustomer(customerId: string): Promise<CbsCustomer | null> {
    const customers = await (await this.data()).read('customers');
    const row = customers.find((item) => sameId(item.customerId, customerId));
    return row ? toCustomer(row) : null;
  }

  async verifyCustomer(phone: string, factor: VerificationFactor): Promise<CbsVerification> {
    const store = await this.data();
    const last10 = phoneLast10(phone);
    const candidates = (await store.read('customers')).filter((row) => last10.length === 10 && phoneLast10(row.phoneNumber) === last10);
    if (!candidates.length) return { verified: false, reason: 'not_found' };
    const cards = await store.read('cards');

    const match = candidates.find((row) => {
      if (factor.dateOfBirth && dateOnly(row.dateOfBirth) === factor.dateOfBirth.trim()) return true;
      if (factor.cardLast4 && cards.some((card) => sameId(card.customerId, row.customerId) && card.cardLast4 === factor.cardLast4!.trim())) return true;
      if (factor.customerCode && sameCustomerCode(row.customerCode, factor.customerCode)) return true;
      return false;
    });
    if (!match) return { verified: false, reason: 'mismatch' };
    if (match.status !== 'active') return { verified: false, reason: 'customer_blocked' };
    return { verified: true, customer: toCustomer(match) };
  }

  /* ───────────────────────────── read ───────────────────────────── */

  async listAccounts(customerId: string): Promise<CbsAccount[]> {
    const rows = await (await this.data()).read('accounts');
    return rows.filter((row) => sameId(row.customerId, customerId)).map(toAccount);
  }

  async getRecentTransactions(accountId: string, limit: number): Promise<CbsTransaction[]> {
    const rows = await (await this.data()).read('transactions');
    return rows
      .filter((row) => sameId(row.accountId, accountId))
      .sort((a, b) => new Date(b.postedAt).getTime() - new Date(a.postedAt).getTime())
      .slice(0, Math.max(1, Math.min(limit, 50)))
      .map((row) => ({
        transactionId: row.transactionId,
        accountId: row.accountId,
        postedAt: new Date(row.postedAt).toISOString(),
        description: row.description,
        amount: Number(row.amount),
        direction: row.direction,
        balanceAfter: row.balanceAfter === null ? null : Number(row.balanceAfter),
      }));
  }

  async listCards(customerId: string): Promise<CbsCard[]> {
    const store = await this.data();
    const [cards, accounts] = await Promise.all([store.read('cards'), store.read('accounts')]);
    return cards.filter((row) => sameId(row.customerId, customerId)).map((row) => toCard(row, accounts));
  }

  async listServiceRequests(customerId: string): Promise<CbsServiceRequest[]> {
    const store = await this.data();
    const [requests, accounts] = await Promise.all([store.read('requests'), store.read('accounts')]);
    return requests
      .filter((row) => sameId(row.customerId, customerId))
      .sort(newestFirst)
      .map((row) => toRequest(row, accounts));
  }

  async listLoans(customerId: string): Promise<CbsLoan[]> {
    const rows = await (await this.data()).read('loans');
    return rows
      .filter((row) => sameId(row.customerId, customerId))
      .map((row) => ({
        loanId: row.loanId,
        last4: String(row.loanNumber).slice(-4),
        loanType: row.loanType,
        outstandingAmount: Number(row.outstandingAmount),
        emiAmount: Number(row.emiAmount),
        nextEmiDate: dateOnly(row.nextEmiDate),
        status: row.status,
      }));
  }

  async getBankProfile(): Promise<CbsBankProfile> {
    return MOCK_BANK_PROFILE;
  }

  /* ───────────────────────────── write ───────────────────────────── */

  async blockCard(cardId: string, reason: CardBlockReason, idempotencyKey: string): Promise<CbsCardBlock> {
    const store = await this.data();
    const card = (await store.read('cards')).find((row) => sameId(row.cardId, cardId));
    if (!card) throw new CbsError('not_found', 'card not found');
    if (card.status === 'blocked' && card.blockReference) {
      return { cardId: card.cardId, last4: card.cardLast4, status: 'blocked', blockReference: card.blockReference, alreadyBlocked: true };
    }
    if (card.status !== 'active') throw new CbsError('conflict', `card is ${card.status}`);
    const updated: BankCardEntity = {
      ...card,
      status: 'blocked',
      blockReason: reason,
      blockReference: `BLK-${shortCode(idempotencyKey)}`,
      blockedAt: new Date(),
    };
    await store.saveCard(updated);
    return { cardId: card.cardId, last4: card.cardLast4, status: 'blocked', blockReference: updated.blockReference!, alreadyBlocked: false };
  }

  async createServiceRequest(input: {
    customerId: string;
    kind: ServiceRequestKind;
    accountId?: string;
    details: Record<string, unknown>;
    idempotencyKey: string;
  }): Promise<CbsServiceRequest> {
    const store = await this.data();
    const [requests, accounts] = await Promise.all([store.read('requests'), store.read('accounts')]);
    const existing = requests.find((row) => row.idempotencyKey === input.idempotencyKey);
    if (existing) return toRequest(existing, accounts);
    if (input.accountId && !accounts.some((row) => sameId(row.accountId, input.accountId) && sameId(row.customerId, input.customerId))) {
      throw new CbsError('invalid_request', 'account does not belong to the customer');
    }
    const now = new Date();
    const row: BankServiceRequestEntity = {
      requestId: randomUUID(),
      reference: `SR-${shortCode(input.idempotencyKey)}`,
      customerId: input.customerId,
      accountId: input.accountId ?? null,
      kind: input.kind,
      status: 'open',
      detailsJson: JSON.stringify(input.details).slice(0, 1000),
      channel: 'ivr',
      idempotencyKey: input.idempotencyKey,
      createdAt: now,
      updatedAt: now,
    };
    await store.saveRequest(row);
    return toRequest(row, accounts);
  }

  /* ───────────────────────────── staff ───────────────────────────── */

  async searchCustomers(query: string, limit: number): Promise<CbsCustomer[]> {
    const text = String(query || '').trim().toLowerCase();
    const digits = text.replace(/\D/g, '');
    const rows = await (await this.data()).read('customers');
    return rows
      .filter(
        (row) =>
          !text ||
          row.fullName.toLowerCase().includes(text) ||
          row.customerCode.toLowerCase().includes(text) ||
          (digits.length >= 4 && phoneLast10(row.phoneNumber).includes(digits)),
      )
      .sort((a, b) => a.fullName.localeCompare(b.fullName))
      .slice(0, limit)
      .map(toCustomer);
  }

  async listAllServiceRequests(filter: { status?: ServiceRequestStatus; limit: number }): Promise<CbsServiceRequest[]> {
    const store = await this.data();
    const [requests, accounts] = await Promise.all([store.read('requests'), store.read('accounts')]);
    return requests
      .filter((row) => !filter.status || row.status === filter.status)
      .sort(newestFirst)
      .slice(0, filter.limit)
      .map((row) => toRequest(row, accounts));
  }

  async updateServiceRequestStatus(requestId: string, status: ServiceRequestStatus): Promise<CbsServiceRequest> {
    const store = await this.data();
    const [requests, accounts] = await Promise.all([store.read('requests'), store.read('accounts')]);
    const row = requests.find((item) => sameId(item.requestId, requestId));
    if (!row) throw new CbsError('not_found', 'service request not found');
    const updated = { ...row, status, updatedAt: new Date() };
    await store.saveRequest(updated);
    return toRequest(updated, accounts);
  }

  async health(): Promise<CbsHealth> {
    const started = Date.now();
    const store = await this.data();
    return {
      provider: this.provider,
      ok: true,
      latencyMs: Date.now() - started,
      detail: store.kind === 'database' ? 'Demo bank in the Bank* tables.' : 'Demo bank in memory (013_banking_mock.sql not applied).',
    };
  }
}

/* ───────────────────────────── mapping ───────────────────────────── */

function sameId(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();
}

/** "BNK-1001", "bnk 1001" and "1001" are the same customer id. */
function sameCustomerCode(stored: string, spoken: string): boolean {
  const a = stored.replace(/[^a-z0-9]/gi, '').toUpperCase();
  const b = spoken.replace(/[^a-z0-9]/gi, '').toUpperCase();
  if (!b) return false;
  return a === b || (/^\d{4,}$/.test(b) && /\d+$/.exec(a)?.[0] === b);
}

function dateOnly(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function shortCode(key: string): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = createHash('sha256').update(key).digest();
  return Array.from(bytes.subarray(0, 6), (byte) => alphabet[byte % alphabet.length]).join('');
}

function newestFirst(a: { createdAt: Date | string }, b: { createdAt: Date | string }): number {
  return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
}

function toCustomer(row: BankCustomerEntity): CbsCustomer {
  return {
    customerId: row.customerId,
    customerCode: row.customerCode,
    fullName: row.fullName,
    phoneNumber: row.phoneNumber,
    status: row.status,
    segment: row.segment,
    branchName: row.branchName,
  };
}

function toAccount(row: BankAccountEntity): CbsAccount {
  const { last4, masked } = maskAccountNumber(row.accountNumber);
  return {
    accountId: row.accountId,
    last4,
    maskedNumber: masked,
    accountType: row.accountType,
    currency: row.currency,
    availableBalance: Number(row.availableBalance),
    ledgerBalance: Number(row.ledgerBalance),
    status: row.status,
  };
}

function toCard(row: BankCardEntity, accounts: BankAccountEntity[]): CbsCard {
  const account = row.accountId ? accounts.find((item) => sameId(item.accountId, row.accountId)) : undefined;
  return {
    cardId: row.cardId,
    last4: row.cardLast4,
    cardType: row.cardType,
    network: row.network,
    status: row.status,
    linkedAccountLast4: account ? String(account.accountNumber).slice(-4) : null,
    blockReference: row.blockReference,
  };
}

function toRequest(row: BankServiceRequestEntity, accounts: BankAccountEntity[]): CbsServiceRequest {
  const account = row.accountId ? accounts.find((item) => sameId(item.accountId, row.accountId)) : undefined;
  let details: Record<string, unknown> = {};
  try {
    details = row.detailsJson ? JSON.parse(row.detailsJson) : {};
  } catch {
    details = {};
  }
  return {
    requestId: row.requestId,
    reference: row.reference,
    customerId: row.customerId,
    kind: row.kind as ServiceRequestKind,
    status: row.status as ServiceRequestStatus,
    accountLast4: account ? String(account.accountNumber).slice(-4) : null,
    details,
    channel: row.channel,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}
