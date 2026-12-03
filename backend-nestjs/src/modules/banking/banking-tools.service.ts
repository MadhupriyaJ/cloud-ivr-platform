import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { RealtimeTool } from '../realtime/azure-realtime';
import { DomainToolkit, ToolCallContext, ToolkitDomain, ToolResult, normalizeIndustry } from '../realtime/domain-toolkit';
import { AuditService } from '../audit/audit.service';
import { TelemetryService } from '../../common/telemetry';
import { normalizeMobile } from '../../common/phone';
import { confirmSpokenNumber, PhoneConfirmationState } from '../realtime/phone-confirmation';
import { OtpSessionState, PhoneOtpService } from '../verification/phone-otp.service';
import { maskPhone } from '../../common/masking';
import {
  CardBlockReason,
  CbsAccount,
  CbsAdapter,
  CbsCustomer,
  CbsError,
  VerificationFactor,
} from './cbs/cbs.types';
import { MockCbsAdapter } from './cbs/mock-cbs.adapter';
import { CbsAdapters } from './cbs/cbs-adapters';
import { AdapterDirectory, asDirectory } from '../integrations/per-domain-adapters';
import { cbsIdempotencyKey } from './cbs/http-cbs.adapter';

/**
 * Tools the realtime voice assistant calls on a bank line: verify the caller,
 * balances, recent transactions, card blocking, cheque book / statement
 * requests, service request status and loan EMI. Every fact comes from the
 * core banking system through CbsAdapter (CBS_PROVIDER).
 *
 * Security is enforced here, not left to the model:
 * - nothing about accounts, cards or loans until verify_customer succeeded in
 *   THIS call with the registered mobile plus a second factor;
 * - three failed verifications lock the call (the caller is offered staff);
 * - account, card and loan numbers leave this service as last-4 digits only;
 * - card blocks and service requests are read back and need the caller's yes
 *   in a later turn before they happen;
 * - there are no money-movement tools at all: transfers are never done by IVR.
 */

type BankSession = ToolCallContext & PhoneConfirmationState & OtpSessionState & {
  /** The core banking system of the domain being called (resolved once per call). */
  cbs?: Promise<CbsAdapter>;
  /** Verified this call: may hear balances and make requests. */
  customer?: CbsCustomer;
  failedVerifications: number;
  /** Caller turns so far; undefined when the call bridge does not report them (then no confirmation gate). */
  callerTurns?: number;
  /** A card block / request read back to the caller, waiting for their yes. */
  pendingChange?: { key: string; turn: number };
};

const MAX_VERIFY_ATTEMPTS = 3;
const MAX_TRANSACTIONS = 10;
const BLOCK_REASONS: readonly CardBlockReason[] = ['lost', 'stolen', 'damaged', 'suspected_fraud', 'other'];
const CHANGE_TOOLS = new Set(['block_card', 'request_cheque_book', 'request_statement']);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const accountLast4Param = { type: 'string', description: 'Last 4 digits of the account, when the customer has more than one.' };

const TOOLS: RealtimeTool[] = [
  {
    type: 'function',
    name: 'verify_customer',
    description:
      'Identify the caller. First call with phone_number only (the registered mobile) to check it is registered; ' +
      'then ask for ONE of: date of birth, last 4 digits of their debit or credit card, or customer ID, and call again with it. ' +
      'Required before anything about accounts, cards, requests or loans.',
    parameters: {
      type: 'object',
      properties: {
        phone_number: { type: 'string', description: 'Registered mobile number, digits only. Omit to use the number the caller is calling from.' },
        date_of_birth: { type: 'string', description: 'YYYY-MM-DD.' },
        card_last4: { type: 'string', description: 'Last 4 digits of any of their cards.' },
        customer_id: { type: 'string', description: 'Customer ID as printed on the passbook, e.g. BNK-1001.' },
        otp_code: { type: 'string', description: 'The 6-digit verification code the caller read out, digits only. Only after a code was sent.' },
        resend_otp: { type: 'boolean', description: 'True to send a new code when the caller did not receive it.' },
      },
    },
  },
  {
    type: 'function',
    name: 'get_account_balance',
    description: 'Balances of the verified customer\'s accounts (all, or the one ending in account_last4).',
    parameters: { type: 'object', properties: { account_last4: accountLast4Param } },
  },
  {
    type: 'function',
    name: 'get_recent_transactions',
    description: 'The latest transactions of one account of the verified customer.',
    parameters: {
      type: 'object',
      properties: {
        account_last4: accountLast4Param,
        count: { type: 'number', description: `How many, 1 to ${MAX_TRANSACTIONS}. Default 5.` },
      },
    },
  },
  {
    type: 'function',
    name: 'block_card',
    description:
      'Permanently block a debit or credit card of the verified customer (lost, stolen, damaged or suspected fraud). ' +
      'First returns needs_confirmation with read_back; call again with the same details after the caller says yes.',
    parameters: {
      type: 'object',
      properties: {
        card_last4: { type: 'string', description: 'Last 4 digits of the card to block.' },
        reason: { type: 'string', enum: [...BLOCK_REASONS] },
      },
      required: ['card_last4', 'reason'],
    },
  },
  {
    type: 'function',
    name: 'request_cheque_book',
    description: 'Request a cheque book for a savings or current account, delivered to the registered address. Read back and confirm first.',
    parameters: {
      type: 'object',
      properties: {
        account_last4: accountLast4Param,
        leaves: { type: 'number', enum: [25, 50], description: 'Number of cheque leaves. Default 25.' },
      },
    },
  },
  {
    type: 'function',
    name: 'request_statement',
    description: 'Request an account statement for a date range, sent to the registered email address. Read back and confirm first.',
    parameters: {
      type: 'object',
      properties: {
        account_last4: accountLast4Param,
        from_date: { type: 'string', description: 'YYYY-MM-DD' },
        to_date: { type: 'string', description: 'YYYY-MM-DD' },
      },
      required: ['from_date', 'to_date'],
    },
  },
  {
    type: 'function',
    name: 'list_service_requests',
    description: 'Status of the verified customer\'s service requests (cheque books, statements, card replacements).',
    parameters: { type: 'object', properties: {} },
  },
  {
    type: 'function',
    name: 'get_loan_status',
    description: 'Outstanding amount, EMI and next EMI date of the verified customer\'s loans.',
    parameters: { type: 'object', properties: {} },
  },
];

@Injectable()
export class BankingToolsService implements DomainToolkit {
  readonly industry = 'banking';
  private readonly logger = new Logger(BankingToolsService.name);
  private readonly sessions = new Map<string, BankSession>();
  /** Each bank domain's own core banking system (CbsAdapters); tests may pass one adapter. */
  private readonly directory: AdapterDirectory<CbsAdapter>;

  constructor(
    @Optional() @Inject(CbsAdapters) cbs?: CbsAdapter | AdapterDirectory<CbsAdapter>,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly telemetry?: TelemetryService,
    @Optional() private readonly otp?: PhoneOtpService,
  ) {
    this.directory = asDirectory<CbsAdapter>(cbs ?? new MockCbsAdapter());
  }

  /** The CBS of this call's domain, looked up once and kept for the call. */
  private adapterFor(session: BankSession): Promise<CbsAdapter> {
    session.cbs ??= this.directory.forDomain(session.domainId);
    return session.cbs;
  }

  appliesTo(domain: ToolkitDomain): boolean {
    return normalizeIndustry(domain.industryType) === 'banking' || /bank/i.test(domain.domainCode);
  }

  definitions(): RealtimeTool[] {
    return TOOLS;
  }

  handles(name: string): boolean {
    return TOOLS.some((tool) => tool.name === name);
  }

  instructions(now = new Date()): string {
    const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
    const today = ist.toISOString().slice(0, 10);
    const weekday = ist.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
    return [
      `Today is ${weekday}, ${today} (India time). Work out dates like "last month" from this.`,
      'You are the bank\'s phone assistant. Use the tools for every fact about accounts, balances, transactions, cards, requests and loans. Never invent a number, amount or status.',
      'Tool arguments are always in English letters and digits: dates as YYYY-MM-DD, last-4 digits as four digits.',
      'Before anything about the caller\'s accounts, verify them: call verify_customer with the registered mobile number, then ask for ONE of date of birth, the last 4 digits of their card, or their customer ID, and call verify_customer again with it. Ask for only one factor at a time.',
      'Every mobile number must be proven before anything is booked, cancelled, changed or read out: after the caller confirms the number, the tool sends a 6-digit code to it (needs_otp, otp_sent). Ask the caller to read the code, then call the same tool again with the same number and otp_code. Never say or guess the code yourself. If otp_wrong, ask again; if they did not get it, call with resend_otp true. If otp_unavailable or otp_rate_limited, apologise and offer a staff member. Callers say only the 10-digit number: never ask for +91 or a country code. If the caller says something that is not a mobile number (for example 1234), the tool says it is invalid: tell them it is not a phone number and ask for their correct 10-digit mobile number.',
      'When the caller says a mobile number, call the tool with it right away; do not read it back yourself first. The tool returns needs_number_confirmation with read_back.mobile: read those digits back, wait for a yes, then call the same tool again with the same number. If a tool says the number is invalid, ask for it again digit by digit.',
      'If verify_customer returns locked, do not try again: apologise and call escalate_to_human.',
      'Never ask for or accept a full card number, CVV, PIN, OTP, password or net-banking login. If the caller starts to say one, stop them: the bank never asks for these. Never say a full account or card number; refer to them by their last 4 digits.',
      'A lost or stolen card is urgent: verify quickly, then block the card before anything else.',
      'block_card, request_cheque_book and request_statement first return needs_confirmation with read_back: read it to the caller, ask if it is correct, and stop. Only after a clear yes in the caller\'s next turn call the same tool again with exactly the same details. Card blocking is permanent: say so in the read back.',
      'After a block or request, give the reference letter by letter.',
      'Money cannot be moved on this line: for transfers, payments or bill payments tell the caller to use net banking, the mobile app or a branch. Never promise a transfer.',
      'Say amounts the way people say them in rupees, in the caller\'s language, using lakh and crore for large amounts (for example "one lakh twenty-five thousand four hundred rupees"). Say dates naturally.',
      'Reply in the caller\'s language (English or Tamil); tool arguments stay in English.',
      'For complaints, disputes, fraud reported on transactions, or anything the tools cannot do, call escalate_to_human.',
    ].join(' ');
  }

  async directoryContext(key: string): Promise<{ instructions: string; vocabulary: string }> {
    const session = this.sessions.get(key);
    const organizationName = session?.organizationName ?? 'The bank';
    const vocabulary = [
      `${organizationName}.`,
      'Savings account, current account, fixed deposit, debit card, credit card, cheque book, account statement, EMI, home loan, RuPay, Visa, Mastercard.',
    ].join(' ');
    try {
      if (!session) throw new Error('No session.');
      const profile = await (await this.adapterFor(session)).getBankProfile();
      const parts = [
        profile.products.length ? `${organizationName} offers: ${profile.products.join(', ')}.` : '',
        profile.branches.length
          ? `Branches: ${profile.branches.map((branch) => `${branch.name}, ${branch.city} (${branch.hours})`).join('; ')}.`
          : '',
        profile.helpline ? `Helpline: ${profile.helpline}.` : '',
        'Only mention products and branches listed here.',
      ];
      return { instructions: parts.filter(Boolean).join(' '), vocabulary };
    } catch {
      return { instructions: '', vocabulary };
    }
  }

  startSession(key: string, context: ToolCallContext): void {
    this.sessions.set(key, { ...context, failedVerifications: 0 });
  }

  endSession(key: string): void {
    this.sessions.delete(key);
  }

  noteCallerTurn(key: string): void {
    const session = this.sessions.get(key);
    if (session) session.callerTurns = (session.callerTurns ?? 0) + 1;
  }

  /** Same pattern as the hospital tools: read back now, act on the same request from a LATER caller turn. */
  private confirmationGate(session: BankSession, key: string, readBack: Record<string, unknown>): ToolResult | null {
    if (session.callerTurns === undefined) return null;
    const pending = session.pendingChange;
    if (pending && pending.key === key && session.callerTurns > pending.turn) {
      session.pendingChange = undefined;
      return null;
    }
    session.pendingChange = { key, turn: session.callerTurns };
    return {
      ok: false,
      needs_confirmation: true,
      read_back: readBack,
      message:
        'Not done yet. Read read_back to the caller in their language and ask if it is correct. Stop and wait. ' +
        'Only after a clear yes in their next turn, call the same tool again with exactly the same details.',
    };
  }

  async execute(key: string, name: string, args: Record<string, any>): Promise<ToolResult> {
    const session = this.sessions.get(key);
    if (!session) return { ok: false, error: 'No active call session.' };
    const started = Date.now();
    try {
      const result = await this.run(session, await this.adapterFor(session), name, args || {});
      this.auditToolCall(session, name, result);
      this.telemetry?.metric('tool.duration_ms', Date.now() - started, { tool: name, ok: result.ok !== false });
      return result;
    } catch (error: any) {
      this.logger.warn(`Tool ${name} failed: ${error?.message || error}`);
      this.auditToolCall(session, name, { ok: false, error: 'exception' });
      this.telemetry?.event('tool.failure', { tool: name, kind: error instanceof CbsError ? error.kind : 'exception' });
      if (error instanceof CbsError && (error.kind === 'conflict' || error.kind === 'not_found' || error.kind === 'invalid_request')) {
        return { ok: false, error: error.toToolMessage() };
      }
      // system_error lets the call bridge count repeated system failures and hand over.
      return { ok: false, system_error: true, error: 'The bank system could not complete this request. Apologise and offer a staff member.' };
    }
  }

  private async run(session: BankSession, cbs: CbsAdapter, name: string, args: Record<string, any>): Promise<ToolResult> {
    switch (name) {
      case 'verify_customer':
        return this.verifyCustomer(cbs, session, args);
      case 'get_account_balance':
        return this.withCustomer(session, (customer) => this.balances(cbs, customer, args));
      case 'get_recent_transactions':
        return this.withCustomer(session, (customer) => this.transactions(cbs, customer, args));
      case 'block_card':
        return this.withCustomer(session, (customer) => this.blockCard(cbs, session, customer, args));
      case 'request_cheque_book':
        return this.withCustomer(session, (customer) => this.chequeBook(cbs, session, customer, args));
      case 'request_statement':
        return this.withCustomer(session, (customer) => this.statement(cbs, session, customer, args));
      case 'list_service_requests':
        return this.withCustomer(session, (customer) => this.serviceRequests(cbs, customer));
      case 'get_loan_status':
        return this.withCustomer(session, (customer) => this.loans(cbs, customer));
      default:
        return { ok: false, error: `Unknown tool ${name}. This line cannot do that; offer a staff member.` };
    }
  }

  /* ───────────────────────────── identity ───────────────────────────── */

  private async verifyCustomer(cbs: CbsAdapter, session: BankSession, args: Record<string, any>): Promise<ToolResult> {
    if (session.failedVerifications >= MAX_VERIFY_ATTEMPTS) return lockedResult();

    const rawPhone = String(args.phone_number || '').trim() || session.callerPhone || '';
    const phone = normalizeMobile(rawPhone);
    if (!phone.ok) return { ok: false, invalid_number: true, error: `${phone.reason} That is not a valid mobile number. Tell the caller so and ask for their correct 10-digit mobile number (Indian mobiles start with 6, 7, 8 or 9; no +91 needed), digit by digit.` };
    // A number the caller said is read back and confirmed before it is used (caller ID is not).
    const unconfirmed = confirmSpokenNumber(session, phone.e164, Boolean(String(args.phone_number || '').trim()));
    if (unconfirmed) return unconfirmed;
    // Then a one-time code proves the caller has that phone (before anything about the customer is looked up).
    const unproven = await this.otp?.require(session, phone.e164, { code: args.otp_code, resend: Boolean(args.resend_otp) });
    if (unproven) return unproven;

    const factor: VerificationFactor = {};
    const dob = String(args.date_of_birth || '').trim();
    const card = String(args.card_last4 || '').replace(/\D/g, '');
    const code = String(args.customer_id || '').trim();
    if (dob) {
      if (!isRealDate(dob)) return { ok: false, error: 'Date of birth must be a real date as YYYY-MM-DD. Ask again.' };
      factor.dateOfBirth = dob;
    }
    if (card) {
      if (card.length !== 4) return { ok: false, error: 'Card digits must be exactly the last 4. Ask again.' };
      factor.cardLast4 = card;
    }
    if (code) factor.customerCode = code.slice(0, 30);

    if (!factor.dateOfBirth && !factor.cardLast4 && !factor.customerCode) {
      const customers = await cbs.findCustomersByPhone(phone.e164);
      if (!customers.length) {
        return {
          ok: true,
          found: false,
          message: 'No customer is registered with this mobile. Check the number with the caller; a new number is registered at a branch.',
        };
      }
      return {
        ok: true,
        found: true,
        needs_second_factor: true,
        used_caller_id: !String(args.phone_number || '').trim(),
        message: 'Registered. Ask for ONE of: date of birth, last 4 digits of their card, or customer ID, then call verify_customer again.',
      };
    }

    const result = await cbs.verifyCustomer(phone.e164, factor);
    if (result.verified) {
      session.customer = result.customer;
      const [accounts, cards] = await Promise.all([cbs.listAccounts(result.customer.customerId), cbs.listCards(result.customer.customerId)]);
      return {
        ok: true,
        verified: true,
        customer_first_name: result.customer.fullName.split(/\s+/)[0],
        accounts: accounts.map((account) => ({ account_last4: account.last4, type: account.accountType })),
        cards: cards.map((item) => ({ card_last4: item.last4, type: item.cardType, status: item.status })),
        message: 'Verified. Greet them by first name and help with their request.',
      };
    }
    if (result.reason === 'not_found') {
      return { ok: false, found: false, message: 'No customer is registered with this mobile. Check the number with the caller.' };
    }
    if (result.reason === 'customer_blocked') {
      return { ok: false, restricted: true, message: 'This customer\'s access is restricted. Do not discuss the account; offer a staff member.' };
    }
    session.failedVerifications += 1;
    const left = MAX_VERIFY_ATTEMPTS - session.failedVerifications;
    if (left <= 0) return lockedResult();
    return {
      ok: false,
      verified: false,
      attempts_left: left,
      message: 'That does not match our records. Without saying which detail was wrong, ask for it again or for another of the three factors.',
    };
  }

  private async withCustomer(session: BankSession, action: (customer: CbsCustomer) => Promise<ToolResult>): Promise<ToolResult> {
    if (session.failedVerifications >= MAX_VERIFY_ATTEMPTS) return lockedResult();
    if (!session.customer) {
      return {
        ok: false,
        needs_verification: true,
        message: 'The caller is not verified yet. Call verify_customer with their registered mobile and one verification factor first.',
      };
    }
    return action(session.customer);
  }

  /* ───────────────────────────── read ───────────────────────────── */

  private async balances(cbs: CbsAdapter, customer: CbsCustomer, args: Record<string, any>): Promise<ToolResult> {
    const accounts = await cbs.listAccounts(customer.customerId);
    const wanted = last4Of(args.account_last4);
    const chosen = wanted ? accounts.filter((account) => account.last4 === wanted) : accounts;
    if (!chosen.length) return noSuchAccount(wanted, accounts);
    return {
      ok: true,
      balances: chosen.map((account) => ({
        account_last4: account.last4,
        type: account.accountType,
        available_balance: account.availableBalance,
        available_balance_text: rupees(account.availableBalance),
        ...(account.ledgerBalance !== account.availableBalance
          ? { ledger_balance: account.ledgerBalance, note: 'Ledger balance includes amounts not yet cleared.' }
          : {}),
        currency: account.currency,
      })),
    };
  }

  private async transactions(cbs: CbsAdapter, customer: CbsCustomer, args: Record<string, any>): Promise<ToolResult> {
    const accounts = (await cbs.listAccounts(customer.customerId)).filter((account) => account.accountType !== 'fixed_deposit');
    const pick = pickAccount(accounts, args.account_last4);
    if ('result' in pick) return pick.result;
    const count = Math.max(1, Math.min(Math.floor(Number(args.count) || 5), MAX_TRANSACTIONS));
    const rows = await cbs.getRecentTransactions(pick.account.accountId, count);
    return {
      ok: true,
      account_last4: pick.account.last4,
      transactions: rows.map((row) => ({
        date: row.postedAt.slice(0, 10),
        description: row.description,
        amount: row.amount,
        amount_text: rupees(row.amount),
        type: row.direction,
      })),
    };
  }

  private async serviceRequests(cbs: CbsAdapter, customer: CbsCustomer): Promise<ToolResult> {
    const rows = await cbs.listServiceRequests(customer.customerId);
    return {
      ok: true,
      requests: rows.slice(0, 5).map((row) => ({
        reference: row.reference,
        kind: row.kind,
        status: row.status,
        raised_on: row.createdAt.slice(0, 10),
        account_last4: row.accountLast4,
      })),
      message: rows.length ? undefined : 'There are no service requests on record.',
    };
  }

  private async loans(cbs: CbsAdapter, customer: CbsCustomer): Promise<ToolResult> {
    const rows = await cbs.listLoans(customer.customerId);
    if (!rows.length) return { ok: true, loans: [], message: 'The customer has no loans with the bank.' };
    return {
      ok: true,
      loans: rows.map((row) => ({
        loan_last4: row.last4,
        type: row.loanType,
        outstanding: row.outstandingAmount,
        outstanding_text: rupees(row.outstandingAmount),
        emi: row.emiAmount,
        emi_text: rupees(row.emiAmount),
        next_emi_date: row.nextEmiDate,
        status: row.status,
      })),
    };
  }

  /* ───────────────────────────── changes ───────────────────────────── */

  private async blockCard(cbs: CbsAdapter, session: BankSession, customer: CbsCustomer, args: Record<string, any>): Promise<ToolResult> {
    const reason = String(args.reason || '').toLowerCase() as CardBlockReason;
    if (!BLOCK_REASONS.includes(reason)) return { ok: false, error: `reason must be one of ${BLOCK_REASONS.join(', ')}.` };
    const cards = await cbs.listCards(customer.customerId);
    const wanted = last4Of(args.card_last4);
    const card = cards.find((item) => item.last4 === wanted);
    if (!card) {
      return {
        ok: false,
        error: 'No card of this customer ends in those digits. Ask which card, using the list.',
        cards: cards.map((item) => ({ card_last4: item.last4, type: item.cardType, status: item.status })),
      };
    }
    if (card.status === 'blocked') {
      return { ok: true, already_blocked: true, card_last4: card.last4, block_reference: card.blockReference, message: 'This card is already blocked.' };
    }

    const gate = this.confirmationGate(session, `block_card:${card.cardId}:${reason}`, {
      card: `${card.cardType} card ending ${card.last4}`,
      reason,
      note: 'Blocking is permanent: this card cannot be used again. A replacement can be requested afterwards.',
    });
    if (gate) return gate;

    const blocked = await cbs.blockCard(card.cardId, reason, cbsIdempotencyKey('block', session.conversationId ?? customer.customerId, card.cardId));
    return {
      ok: true,
      blocked: true,
      already_blocked: blocked.alreadyBlocked,
      card_last4: blocked.last4,
      block_reference: blocked.blockReference,
      message: 'The card is blocked. Give the block reference letter by letter.',
    };
  }

  private async chequeBook(cbs: CbsAdapter, session: BankSession, customer: CbsCustomer, args: Record<string, any>): Promise<ToolResult> {
    const accounts = (await cbs.listAccounts(customer.customerId)).filter((account) => ['savings', 'current'].includes(account.accountType));
    const pick = pickAccount(accounts, args.account_last4);
    if ('result' in pick) return pick.result;
    const leaves = Number(args.leaves) === 50 ? 50 : 25;
    const details = { leaves, delivery: 'registered_address' };

    const gate = this.confirmationGate(session, `cheque_book:${pick.account.accountId}:${leaves}`, {
      request: `cheque book with ${leaves} leaves`,
      account: `${pick.account.accountType} account ending ${pick.account.last4}`,
      delivery: 'to the registered address',
    });
    if (gate) return gate;

    const request = await cbs.createServiceRequest({
      customerId: customer.customerId,
      kind: 'cheque_book',
      accountId: pick.account.accountId,
      details,
      idempotencyKey: cbsIdempotencyKey('cheque_book', session.conversationId ?? customer.customerId, pick.account.accountId, String(leaves)),
    });
    return { ok: true, requested: true, reference: request.reference, status: request.status, message: 'Give the reference letter by letter.' };
  }

  private async statement(cbs: CbsAdapter, session: BankSession, customer: CbsCustomer, args: Record<string, any>): Promise<ToolResult> {
    const from = String(args.from_date || '').trim();
    const to = String(args.to_date || '').trim();
    if (!isRealDate(from) || !isRealDate(to)) return { ok: false, error: 'from_date and to_date must be real dates as YYYY-MM-DD.' };
    if (from > to) return { ok: false, error: 'from_date is after to_date. Check the period with the caller.' };
    const today = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
    if (to > today) return { ok: false, error: 'A statement cannot include future dates.' };

    const accounts = await cbs.listAccounts(customer.customerId);
    const pick = pickAccount(accounts, args.account_last4);
    if ('result' in pick) return pick.result;
    const details = { fromDate: from, toDate: to, delivery: 'registered_email' };

    const gate = this.confirmationGate(session, `statement:${pick.account.accountId}:${from}:${to}`, {
      request: 'account statement',
      account: `${pick.account.accountType} account ending ${pick.account.last4}`,
      period: `${from} to ${to}`,
      delivery: 'to the registered email address',
    });
    if (gate) return gate;

    const request = await cbs.createServiceRequest({
      customerId: customer.customerId,
      kind: 'statement',
      accountId: pick.account.accountId,
      details,
      idempotencyKey: cbsIdempotencyKey('statement', session.conversationId ?? customer.customerId, pick.account.accountId, from, to),
    });
    return { ok: true, requested: true, reference: request.reference, status: request.status, message: 'Give the reference letter by letter.' };
  }

  /* ───────────────────────────── audit ───────────────────────────── */

  /** Every banking tool touches customer data: audited with the caller (masked number) as actor. */
  private auditToolCall(session: BankSession, name: string, result: ToolResult): void {
    if (!this.audit || !this.handles(name)) return;
    this.audit.record({
      action: `ivr_tool.${name}`,
      resourceType: 'bank_customer',
      resourceId: session.customer?.customerId ?? '-',
      category: CHANGE_TOOLS.has(name) ? 'data_change' : 'data_access',
      outcome:
        result.ok === false
          ? result.needs_verification || result.locked || result.needs_confirmation
            ? 'denied'
            : 'failure'
          : 'success',
      actor: { type: 'caller', id: session.callerPhone ? maskPhone(session.callerPhone) : `conversation:${session.conversationId ?? '-'}` },
      metadata: {
        conversationId: session.conversationId,
        verified: result.verified,
        reference: result.reference ?? result.block_reference,
        attemptsLeft: result.attempts_left,
      },
    });
  }
}

/* ───────────────────────────── helpers ───────────────────────────── */

function lockedResult(): ToolResult {
  return {
    ok: false,
    locked: true,
    message: 'Too many failed verification attempts in this call. Do not verify again: apologise and call escalate_to_human.',
  };
}

function last4Of(value: unknown): string {
  return String(value ?? '').replace(/\D/g, '').slice(-4);
}

function noSuchAccount(wanted: string, accounts: CbsAccount[]): ToolResult {
  return {
    ok: false,
    error: wanted ? `No account ends in ${wanted}.` : 'The customer has no eligible account.',
    accounts: accounts.map((account) => ({ account_last4: account.last4, type: account.accountType })),
  };
}

/** The account the caller means: the one ending in account_last4, or the only one. */
function pickAccount(accounts: CbsAccount[], requested: unknown): { account: CbsAccount } | { result: ToolResult } {
  const wanted = last4Of(requested);
  if (wanted) {
    const account = accounts.find((item) => item.last4 === wanted);
    return account ? { account } : { result: noSuchAccount(wanted, accounts) };
  }
  if (accounts.length === 1) return { account: accounts[0] };
  if (!accounts.length) return { result: noSuchAccount('', accounts) };
  return {
    result: {
      ok: false,
      need_account_choice: true,
      accounts: accounts.map((account) => ({ account_last4: account.last4, type: account.accountType })),
      message: 'Ask which account (by type or last 4 digits), then call again with account_last4.',
    },
  };
}

function isRealDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** ₹1,25,400.00 — Indian grouping, so the model reads lakhs correctly. */
function rupees(amount: number): string {
  return `₹${amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
