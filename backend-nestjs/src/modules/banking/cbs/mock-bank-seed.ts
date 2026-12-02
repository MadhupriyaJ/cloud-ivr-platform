/**
 * Demo data of the mock core banking system. The same rows are seeded into
 * the Bank* tables by database/mssql/013_banking_mock.sql and used in memory
 * when those tables do not exist yet, so IVR tests behave the same either way.
 *
 * Fictional people and numbers, except the platform's existing test mobiles
 * (Madhupriya, Lakshmi Priya, and +919123456780 used in the hospital tests).
 */

export type SeedCustomer = {
  customerId: string;
  customerCode: string;
  fullName: string;
  phoneNumber: string;
  dateOfBirth: string;
  email: string;
  segment: string;
  branchName: string;
  status: string;
};
export type SeedAccount = {
  accountId: string;
  customerId: string;
  accountNumber: string;
  accountType: string;
  currency: string;
  availableBalance: number;
  ledgerBalance: number;
  status: string;
};
export type SeedTransaction = {
  transactionId: string;
  accountId: string;
  postedAt: string;
  description: string;
  amount: number;
  direction: 'credit' | 'debit';
  balanceAfter: number;
};
export type SeedCard = {
  cardId: string;
  customerId: string;
  accountId: string | null;
  cardLast4: string;
  cardType: string;
  network: string;
  status: string;
  blockReference: string | null;
  blockReason: string | null;
  blockedAt: string | null;
};
export type SeedServiceRequest = {
  requestId: string;
  reference: string;
  customerId: string;
  accountId: string | null;
  kind: string;
  status: string;
  detailsJson: string;
  channel: string;
  createdAt: string;
};
export type SeedLoan = {
  loanId: string;
  customerId: string;
  loanNumber: string;
  loanType: string;
  outstandingAmount: number;
  emiAmount: number;
  nextEmiDate: string;
  status: string;
};

const id = (kind: number, n: number) => `B${kind}000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const SEED_CUSTOMERS: SeedCustomer[] = [
  { customerId: id(1, 1), customerCode: 'BNK-1001', fullName: 'Madhupriya', phoneNumber: '+918838756536', dateOfBirth: '1998-07-30', email: 'madhupriya@example.com', segment: 'retail', branchName: 'Anna Nagar, Chennai', status: 'active' },
  { customerId: id(1, 2), customerCode: 'BNK-1002', fullName: 'Lakshmi Priya', phoneNumber: '+919000000002', dateOfBirth: '1990-03-14', email: 'lakshmi.priya@example.com', segment: 'retail', branchName: 'T. Nagar, Chennai', status: 'active' },
  { customerId: id(1, 3), customerCode: 'BNK-1003', fullName: 'Karthik Ramesh', phoneNumber: '+919123456780', dateOfBirth: '1988-11-02', email: 'karthik.r@example.com', segment: 'retail', branchName: 'Madurai Main', status: 'active' },
  { customerId: id(1, 4), customerCode: 'BNK-1004', fullName: 'Arun Kumar', phoneNumber: '+919876500011', dateOfBirth: '1979-05-21', email: 'arun.traders@example.com', segment: 'business', branchName: 'RS Puram, Coimbatore', status: 'active' },
  { customerId: id(1, 5), customerCode: 'BNK-1005', fullName: 'Meena Sundaram', phoneNumber: '+919876500022', dateOfBirth: '1958-01-09', email: 'meena.s@example.com', segment: 'senior_citizen', branchName: 'Mylapore, Chennai', status: 'active' },
];

export const SEED_ACCOUNTS: SeedAccount[] = [
  { accountId: id(2, 1), customerId: id(1, 1), accountNumber: '50100234514521', accountType: 'savings', currency: 'INR', availableBalance: 48250.75, ledgerBalance: 48250.75, status: 'active' },
  { accountId: id(2, 2), customerId: id(1, 2), accountNumber: '50100298763390', accountType: 'savings', currency: 'INR', availableBalance: 125400.0, ledgerBalance: 126900.0, status: 'active' },
  { accountId: id(2, 3), customerId: id(1, 3), accountNumber: '50100311207788', accountType: 'savings', currency: 'INR', availableBalance: 23680.4, ledgerBalance: 23680.4, status: 'active' },
  { accountId: id(2, 4), customerId: id(1, 3), accountNumber: '50200311209012', accountType: 'current', currency: 'INR', availableBalance: 310500.0, ledgerBalance: 310500.0, status: 'active' },
  { accountId: id(2, 5), customerId: id(1, 4), accountNumber: '50200455106634', accountType: 'current', currency: 'INR', availableBalance: 892300.25, ledgerBalance: 905300.25, status: 'active' },
  { accountId: id(2, 6), customerId: id(1, 5), accountNumber: '50100566302245', accountType: 'savings', currency: 'INR', availableBalance: 64120.0, ledgerBalance: 64120.0, status: 'active' },
  { accountId: id(2, 7), customerId: id(1, 5), accountNumber: '60300566305510', accountType: 'fixed_deposit', currency: 'INR', availableBalance: 500000.0, ledgerBalance: 500000.0, status: 'active' },
];

/** Twelve November 2026 transactions per operative account, balances worked back from today's balance. */
function transactionsFor(account: SeedAccount, accountIndex: number): SeedTransaction[] {
  const pattern: Array<[string, number, 'credit' | 'debit']> =
    account.accountType === 'current'
      ? [
          ['NEFT from Sri Balaji Stores', 42000, 'credit'],
          ['RTGS to Kaveri Textiles', 75000, 'debit'],
          ['GST payment', 18450, 'debit'],
          ['Cheque deposit 004512', 30500, 'credit'],
          ['UPI collection', 12850, 'credit'],
          ['Salary batch Nov 2026', 96000, 'debit'],
          ['NEFT from Murugan Agencies', 64000, 'credit'],
          ['Electricity bill TANGEDCO', 8420, 'debit'],
          ['Cash deposit branch', 25000, 'credit'],
          ['IMPS to Selvam Transport', 14200, 'debit'],
          ['UPI collection', 9300, 'credit'],
          ['Bank charges', 590, 'debit'],
        ]
      : [
          ['Salary credit', 52000, 'credit'],
          ['UPI to Saravana Stores', 1240, 'debit'],
          ['ATM cash withdrawal', 5000, 'debit'],
          ['Electricity bill TANGEDCO', 1865, 'debit'],
          ['UPI from Priya', 2500, 'credit'],
          ['Amazon purchase', 3299, 'debit'],
          ['Mobile recharge', 299, 'debit'],
          ['Interest credit', 412.5, 'credit'],
          ['UPI to Zomato', 486, 'debit'],
          ['Insurance premium LIC', 4200, 'debit'],
          ['NEFT from Ramesh', 10000, 'credit'],
          ['POS Reliance Fresh', 2140.25, 'debit'],
        ];
  // Newest first: the last pattern entry is the most recent.
  let balance = account.ledgerBalance;
  const rows: SeedTransaction[] = [];
  for (let i = pattern.length - 1; i >= 0; i -= 1) {
    const [description, amount, direction] = pattern[i];
    const day = String(2 + Math.floor((i * 28) / pattern.length)).padStart(2, '0');
    const hour = String(9 + ((i * 5 + accountIndex) % 10)).padStart(2, '0');
    rows.push({
      transactionId: `B3000000-0000-4000-8000-${String(accountIndex * 100 + i + 1).padStart(12, '0')}`,
      accountId: account.accountId,
      postedAt: `2026-11-${day}T${hour}:15:00Z`,
      description,
      amount,
      direction,
      balanceAfter: Math.round(balance * 100) / 100,
    });
    balance += direction === 'credit' ? -amount : amount;
  }
  return rows.reverse();
}

export const SEED_TRANSACTIONS: SeedTransaction[] = SEED_ACCOUNTS.filter((account) => account.accountType !== 'fixed_deposit').flatMap(
  (account, index) => transactionsFor(account, index + 1),
);

export const SEED_CARDS: SeedCard[] = [
  { cardId: id(4, 1), customerId: id(1, 1), accountId: id(2, 1), cardLast4: '4821', cardType: 'debit', network: 'RuPay', status: 'active', blockReference: null, blockReason: null, blockedAt: null },
  { cardId: id(4, 2), customerId: id(1, 2), accountId: id(2, 2), cardLast4: '7302', cardType: 'debit', network: 'Visa', status: 'active', blockReference: null, blockReason: null, blockedAt: null },
  { cardId: id(4, 3), customerId: id(1, 3), accountId: id(2, 3), cardLast4: '5566', cardType: 'debit', network: 'RuPay', status: 'active', blockReference: null, blockReason: null, blockedAt: null },
  { cardId: id(4, 4), customerId: id(1, 3), accountId: null, cardLast4: '9014', cardType: 'credit', network: 'Mastercard', status: 'active', blockReference: null, blockReason: null, blockedAt: null },
  { cardId: id(4, 5), customerId: id(1, 4), accountId: id(2, 5), cardLast4: '3318', cardType: 'debit', network: 'Visa', status: 'active', blockReference: null, blockReason: null, blockedAt: null },
  { cardId: id(4, 6), customerId: id(1, 5), accountId: id(2, 6), cardLast4: '6240', cardType: 'debit', network: 'RuPay', status: 'active', blockReference: null, blockReason: null, blockedAt: null },
  { cardId: id(4, 7), customerId: id(1, 5), accountId: id(2, 6), cardLast4: '1187', cardType: 'debit', network: 'RuPay', status: 'blocked', blockReference: 'BLK-H2K9QW', blockReason: 'lost', blockedAt: '2026-09-18T10:30:00Z' },
];

export const SEED_SERVICE_REQUESTS: SeedServiceRequest[] = [
  { requestId: id(5, 1), reference: 'SR-4KD72P', customerId: id(1, 2), accountId: id(2, 2), kind: 'cheque_book', status: 'open', detailsJson: '{"leaves":25}', channel: 'branch', createdAt: '2026-11-28T11:05:00Z' },
];

export const SEED_LOANS: SeedLoan[] = [
  { loanId: id(6, 1), customerId: id(1, 3), loanNumber: 'HL0031120456', loanType: 'home_loan', outstandingAmount: 2845000.0, emiAmount: 28450.0, nextEmiDate: '2026-12-05', status: 'active' },
  { loanId: id(6, 2), customerId: id(1, 4), loanNumber: 'BL0045510987', loanType: 'business_loan', outstandingAmount: 640000.0, emiAmount: 21800.0, nextEmiDate: '2026-12-10', status: 'active' },
];

export const MOCK_BANK_PROFILE = {
  products: ['Savings account', 'Current account', 'Fixed deposit', 'Debit and credit cards', 'Home loan', 'Personal loan', 'Business loan'],
  branches: [
    { name: 'Anna Nagar', city: 'Chennai', hours: 'Monday to Saturday, 10 am to 4 pm (closed 2nd and 4th Saturday)' },
    { name: 'T. Nagar', city: 'Chennai', hours: 'Monday to Saturday, 10 am to 4 pm (closed 2nd and 4th Saturday)' },
    { name: 'Madurai Main', city: 'Madurai', hours: 'Monday to Saturday, 10 am to 4 pm (closed 2nd and 4th Saturday)' },
    { name: 'RS Puram', city: 'Coimbatore', hours: 'Monday to Saturday, 10 am to 4 pm (closed 2nd and 4th Saturday)' },
  ],
  helpline: '1800 200 1234 (24x7 card blocking)',
};
