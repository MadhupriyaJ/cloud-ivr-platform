import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * Tables of the MOCK core banking system (database/mssql/013_banking_mock.sql).
 * Only MockCbsAdapter reads them. In production (CBS_PROVIDER=http) the bank's
 * own CBS holds this data and these tables stay unused. Only card last-4
 * digits are stored: even the mock never holds a full card number.
 */

const money = {
  type: 'decimal' as const,
  precision: 18,
  scale: 2,
  transformer: { to: (value: number) => value, from: (value: string | number | null) => (value === null ? null : Number(value)) },
};

@Entity({ name: 'BankCustomers' })
export class BankCustomerEntity {
  @PrimaryColumn('uniqueidentifier', { name: 'CustomerId' }) customerId!: string;
  @Column({ name: 'CustomerCode', type: 'nvarchar', length: 30 }) customerCode!: string;
  @Column({ name: 'FullName', type: 'nvarchar', length: 120 }) fullName!: string;
  @Column({ name: 'PhoneNumber', type: 'nvarchar', length: 20 }) phoneNumber!: string;
  @Column({ name: 'DateOfBirth', type: 'date', nullable: true }) dateOfBirth!: string | Date | null;
  @Column({ name: 'Email', type: 'nvarchar', length: 180, nullable: true }) email!: string | null;
  @Column({ name: 'Segment', type: 'nvarchar', length: 40, nullable: true }) segment!: string | null;
  @Column({ name: 'BranchName', type: 'nvarchar', length: 120, nullable: true }) branchName!: string | null;
  @Column({ name: 'Status', type: 'nvarchar', length: 20 }) status!: string;
}

@Entity({ name: 'BankAccounts' })
export class BankAccountEntity {
  @PrimaryColumn('uniqueidentifier', { name: 'AccountId' }) accountId!: string;
  @Column({ name: 'CustomerId', type: 'uniqueidentifier' }) customerId!: string;
  @Column({ name: 'AccountNumber', type: 'nvarchar', length: 20 }) accountNumber!: string;
  @Column({ name: 'AccountType', type: 'nvarchar', length: 20 }) accountType!: string;
  @Column({ name: 'Currency', type: 'char', length: 3 }) currency!: string;
  @Column({ name: 'AvailableBalance', ...money }) availableBalance!: number;
  @Column({ name: 'LedgerBalance', ...money }) ledgerBalance!: number;
  @Column({ name: 'Status', type: 'nvarchar', length: 20 }) status!: string;
}

@Entity({ name: 'BankTransactions' })
export class BankTransactionEntity {
  @PrimaryColumn('uniqueidentifier', { name: 'TransactionId' }) transactionId!: string;
  @Column({ name: 'AccountId', type: 'uniqueidentifier' }) accountId!: string;
  @Column({ name: 'PostedAt', type: 'datetime2' }) postedAt!: Date;
  @Column({ name: 'Description', type: 'nvarchar', length: 200 }) description!: string;
  @Column({ name: 'Amount', ...money }) amount!: number;
  @Column({ name: 'Direction', type: 'nvarchar', length: 6 }) direction!: 'credit' | 'debit';
  @Column({ name: 'BalanceAfter', ...money, nullable: true }) balanceAfter!: number | null;
}

@Entity({ name: 'BankCards' })
export class BankCardEntity {
  @PrimaryColumn('uniqueidentifier', { name: 'CardId' }) cardId!: string;
  @Column({ name: 'CustomerId', type: 'uniqueidentifier' }) customerId!: string;
  @Column({ name: 'AccountId', type: 'uniqueidentifier', nullable: true }) accountId!: string | null;
  @Column({ name: 'CardLast4', type: 'char', length: 4 }) cardLast4!: string;
  @Column({ name: 'CardType', type: 'nvarchar', length: 20 }) cardType!: string;
  @Column({ name: 'Network', type: 'nvarchar', length: 20, nullable: true }) network!: string | null;
  @Column({ name: 'Status', type: 'nvarchar', length: 20 }) status!: string;
  @Column({ name: 'BlockReference', type: 'nvarchar', length: 20, nullable: true }) blockReference!: string | null;
  @Column({ name: 'BlockReason', type: 'nvarchar', length: 30, nullable: true }) blockReason!: string | null;
  @Column({ name: 'BlockedAt', type: 'datetime2', nullable: true }) blockedAt!: Date | null;
}

@Entity({ name: 'BankServiceRequests' })
export class BankServiceRequestEntity {
  @PrimaryColumn('uniqueidentifier', { name: 'RequestId' }) requestId!: string;
  @Column({ name: 'Reference', type: 'nvarchar', length: 20 }) reference!: string;
  @Column({ name: 'CustomerId', type: 'uniqueidentifier' }) customerId!: string;
  @Column({ name: 'AccountId', type: 'uniqueidentifier', nullable: true }) accountId!: string | null;
  @Column({ name: 'Kind', type: 'nvarchar', length: 30 }) kind!: string;
  @Column({ name: 'Status', type: 'nvarchar', length: 20 }) status!: string;
  @Column({ name: 'DetailsJson', type: 'nvarchar', length: 1000, nullable: true }) detailsJson!: string | null;
  @Column({ name: 'Channel', type: 'nvarchar', length: 20 }) channel!: string;
  @Column({ name: 'IdempotencyKey', type: 'nvarchar', length: 64, nullable: true }) idempotencyKey!: string | null;
  @Column({ name: 'CreatedAt', type: 'datetime2' }) createdAt!: Date;
  @Column({ name: 'UpdatedAt', type: 'datetime2' }) updatedAt!: Date;
}

@Entity({ name: 'BankLoans' })
export class BankLoanEntity {
  @PrimaryColumn('uniqueidentifier', { name: 'LoanId' }) loanId!: string;
  @Column({ name: 'CustomerId', type: 'uniqueidentifier' }) customerId!: string;
  @Column({ name: 'LoanNumber', type: 'nvarchar', length: 20 }) loanNumber!: string;
  @Column({ name: 'LoanType', type: 'nvarchar', length: 30 }) loanType!: string;
  @Column({ name: 'OutstandingAmount', ...money }) outstandingAmount!: number;
  @Column({ name: 'EmiAmount', ...money }) emiAmount!: number;
  @Column({ name: 'NextEmiDate', type: 'date', nullable: true }) nextEmiDate!: string | Date | null;
  @Column({ name: 'Status', type: 'nvarchar', length: 20 }) status!: string;
}

export const MOCK_BANK_ENTITIES = [
  BankCustomerEntity,
  BankAccountEntity,
  BankTransactionEntity,
  BankCardEntity,
  BankServiceRequestEntity,
  BankLoanEntity,
];
