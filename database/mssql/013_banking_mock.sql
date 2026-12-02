/* ─────────────────────────────────────────────────────────────
   013 — Mock core banking system (demo bank for the Banking IVR)
   Additive and idempotent: safe to run again.

   These tables are ONLY read by MockCbsAdapter (CBS_PROVIDER=mock).
   In production (CBS_PROVIDER=http) the bank's own core banking system
   holds this data and these tables stay empty / unused.
   See docs/CBS_INTEGRATION.md.

   Cards store only the last 4 digits: even the mock never holds a
   full card number. Seed rows are generated from
   backend-nestjs/src/modules/banking/cbs/mock-bank-seed.ts (the same
   data the IVR serves from memory before this script has run).
   ───────────────────────────────────────────────────────────── */

IF OBJECT_ID('BankCustomers', 'U') IS NULL
CREATE TABLE BankCustomers (
    CustomerId    UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWID(),
    CustomerCode  NVARCHAR(30)  NOT NULL,             -- CIF as printed on the passbook
    FullName      NVARCHAR(120) NOT NULL,
    PhoneNumber   NVARCHAR(20)  NOT NULL,             -- registered mobile, E.164
    DateOfBirth   DATE NULL,
    Email         NVARCHAR(180) NULL,
    Segment       NVARCHAR(40)  NULL,                 -- retail | business | senior_citizen
    BranchName    NVARCHAR(120) NULL,
    Status        NVARCHAR(20)  NOT NULL DEFAULT 'active',
    CreatedAt     DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_BankCustomers_Code' AND object_id = OBJECT_ID('BankCustomers'))
    CREATE UNIQUE INDEX UX_BankCustomers_Code ON BankCustomers (CustomerCode);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_BankCustomers_Phone' AND object_id = OBJECT_ID('BankCustomers'))
    CREATE INDEX IX_BankCustomers_Phone ON BankCustomers (PhoneNumber);
GO

IF OBJECT_ID('BankAccounts', 'U') IS NULL
CREATE TABLE BankAccounts (
    AccountId        UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWID(),
    CustomerId       UNIQUEIDENTIFIER NOT NULL REFERENCES BankCustomers (CustomerId),
    AccountNumber    NVARCHAR(20)  NOT NULL,          -- never leaves MockCbsAdapter unmasked
    AccountType      NVARCHAR(20)  NOT NULL,          -- savings | current | fixed_deposit
    Currency         CHAR(3)       NOT NULL DEFAULT 'INR',
    AvailableBalance DECIMAL(18,2) NOT NULL,
    LedgerBalance    DECIMAL(18,2) NOT NULL,
    Status           NVARCHAR(20)  NOT NULL DEFAULT 'active'
);
GO

IF OBJECT_ID('BankTransactions', 'U') IS NULL
CREATE TABLE BankTransactions (
    TransactionId UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWID(),
    AccountId     UNIQUEIDENTIFIER NOT NULL REFERENCES BankAccounts (AccountId),
    PostedAt      DATETIME2     NOT NULL,
    Description   NVARCHAR(200) NOT NULL,
    Amount        DECIMAL(18,2) NOT NULL,             -- always positive
    Direction     NVARCHAR(6)   NOT NULL,             -- credit | debit
    BalanceAfter  DECIMAL(18,2) NULL
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_BankTransactions_Account' AND object_id = OBJECT_ID('BankTransactions'))
    CREATE INDEX IX_BankTransactions_Account ON BankTransactions (AccountId, PostedAt DESC);
GO

IF OBJECT_ID('BankCards', 'U') IS NULL
CREATE TABLE BankCards (
    CardId          UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWID(),
    CustomerId      UNIQUEIDENTIFIER NOT NULL REFERENCES BankCustomers (CustomerId),
    AccountId       UNIQUEIDENTIFIER NULL REFERENCES BankAccounts (AccountId),
    CardLast4       CHAR(4)       NOT NULL,
    CardType        NVARCHAR(20)  NOT NULL,           -- debit | credit
    Network         NVARCHAR(20)  NULL,
    Status          NVARCHAR(20)  NOT NULL DEFAULT 'active',  -- active | blocked | expired
    BlockReference  NVARCHAR(20)  NULL,
    BlockReason     NVARCHAR(30)  NULL,
    BlockedAt       DATETIME2     NULL
);
GO

IF OBJECT_ID('BankServiceRequests', 'U') IS NULL
CREATE TABLE BankServiceRequests (
    RequestId       UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWID(),
    Reference       NVARCHAR(20)  NOT NULL,
    CustomerId      UNIQUEIDENTIFIER NOT NULL REFERENCES BankCustomers (CustomerId),
    AccountId       UNIQUEIDENTIFIER NULL REFERENCES BankAccounts (AccountId),
    Kind            NVARCHAR(30)  NOT NULL,           -- cheque_book | statement | card_replacement | other
    Status          NVARCHAR(20)  NOT NULL DEFAULT 'open',  -- open | in_progress | completed | rejected
    DetailsJson     NVARCHAR(1000) NULL,
    Channel         NVARCHAR(20)  NOT NULL DEFAULT 'ivr',
    IdempotencyKey  NVARCHAR(64)  NULL,               -- same key = same request (no duplicates on retry)
    CreatedAt       DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedAt       DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_BankServiceRequests_Idempotency' AND object_id = OBJECT_ID('BankServiceRequests'))
    CREATE UNIQUE INDEX UX_BankServiceRequests_Idempotency ON BankServiceRequests (IdempotencyKey) WHERE IdempotencyKey IS NOT NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_BankServiceRequests_Reference' AND object_id = OBJECT_ID('BankServiceRequests'))
    CREATE UNIQUE INDEX UX_BankServiceRequests_Reference ON BankServiceRequests (Reference);
GO

IF OBJECT_ID('BankLoans', 'U') IS NULL
CREATE TABLE BankLoans (
    LoanId            UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWID(),
    CustomerId        UNIQUEIDENTIFIER NOT NULL REFERENCES BankCustomers (CustomerId),
    LoanNumber        NVARCHAR(20)  NOT NULL,
    LoanType          NVARCHAR(30)  NOT NULL,         -- home_loan | personal_loan | business_loan
    OutstandingAmount DECIMAL(18,2) NOT NULL,
    EmiAmount         DECIMAL(18,2) NOT NULL,
    NextEmiDate       DATE NULL,
    Status            NVARCHAR(20)  NOT NULL DEFAULT 'active'
);
GO

/* ───────────────────────── demo data ───────────────────────── */

-- BankCustomers
IF NOT EXISTS (SELECT 1 FROM dbo.BankCustomers WHERE CustomerId = 'B1000000-0000-4000-8000-000000000001')
  INSERT INTO dbo.BankCustomers (CustomerId, CustomerCode, FullName, PhoneNumber, DateOfBirth, Email, Segment, BranchName, Status) VALUES (N'B1000000-0000-4000-8000-000000000001', N'BNK-1001', N'Madhupriya', N'+918838756536', N'1998-07-30', N'madhupriya@example.com', N'retail', N'Anna Nagar, Chennai', N'active');
IF NOT EXISTS (SELECT 1 FROM dbo.BankCustomers WHERE CustomerId = 'B1000000-0000-4000-8000-000000000002')
  INSERT INTO dbo.BankCustomers (CustomerId, CustomerCode, FullName, PhoneNumber, DateOfBirth, Email, Segment, BranchName, Status) VALUES (N'B1000000-0000-4000-8000-000000000002', N'BNK-1002', N'Lakshmi Priya', N'+919000000002', N'1990-03-14', N'lakshmi.priya@example.com', N'retail', N'T. Nagar, Chennai', N'active');
IF NOT EXISTS (SELECT 1 FROM dbo.BankCustomers WHERE CustomerId = 'B1000000-0000-4000-8000-000000000003')
  INSERT INTO dbo.BankCustomers (CustomerId, CustomerCode, FullName, PhoneNumber, DateOfBirth, Email, Segment, BranchName, Status) VALUES (N'B1000000-0000-4000-8000-000000000003', N'BNK-1003', N'Karthik Ramesh', N'+919123456780', N'1988-11-02', N'karthik.r@example.com', N'retail', N'Madurai Main', N'active');
IF NOT EXISTS (SELECT 1 FROM dbo.BankCustomers WHERE CustomerId = 'B1000000-0000-4000-8000-000000000004')
  INSERT INTO dbo.BankCustomers (CustomerId, CustomerCode, FullName, PhoneNumber, DateOfBirth, Email, Segment, BranchName, Status) VALUES (N'B1000000-0000-4000-8000-000000000004', N'BNK-1004', N'Arun Kumar', N'+919876500011', N'1979-05-21', N'arun.traders@example.com', N'business', N'RS Puram, Coimbatore', N'active');
IF NOT EXISTS (SELECT 1 FROM dbo.BankCustomers WHERE CustomerId = 'B1000000-0000-4000-8000-000000000005')
  INSERT INTO dbo.BankCustomers (CustomerId, CustomerCode, FullName, PhoneNumber, DateOfBirth, Email, Segment, BranchName, Status) VALUES (N'B1000000-0000-4000-8000-000000000005', N'BNK-1005', N'Meena Sundaram', N'+919876500022', N'1958-01-09', N'meena.s@example.com', N'senior_citizen', N'Mylapore, Chennai', N'active');
-- BankAccounts
IF NOT EXISTS (SELECT 1 FROM dbo.BankAccounts WHERE AccountId = 'B2000000-0000-4000-8000-000000000001')
  INSERT INTO dbo.BankAccounts (AccountId, CustomerId, AccountNumber, AccountType, Currency, AvailableBalance, LedgerBalance, Status) VALUES (N'B2000000-0000-4000-8000-000000000001', N'B1000000-0000-4000-8000-000000000001', N'50100234514521', N'savings', N'INR', 48250.75, 48250.75, N'active');
IF NOT EXISTS (SELECT 1 FROM dbo.BankAccounts WHERE AccountId = 'B2000000-0000-4000-8000-000000000002')
  INSERT INTO dbo.BankAccounts (AccountId, CustomerId, AccountNumber, AccountType, Currency, AvailableBalance, LedgerBalance, Status) VALUES (N'B2000000-0000-4000-8000-000000000002', N'B1000000-0000-4000-8000-000000000002', N'50100298763390', N'savings', N'INR', 125400, 126900, N'active');
IF NOT EXISTS (SELECT 1 FROM dbo.BankAccounts WHERE AccountId = 'B2000000-0000-4000-8000-000000000003')
  INSERT INTO dbo.BankAccounts (AccountId, CustomerId, AccountNumber, AccountType, Currency, AvailableBalance, LedgerBalance, Status) VALUES (N'B2000000-0000-4000-8000-000000000003', N'B1000000-0000-4000-8000-000000000003', N'50100311207788', N'savings', N'INR', 23680.4, 23680.4, N'active');
IF NOT EXISTS (SELECT 1 FROM dbo.BankAccounts WHERE AccountId = 'B2000000-0000-4000-8000-000000000004')
  INSERT INTO dbo.BankAccounts (AccountId, CustomerId, AccountNumber, AccountType, Currency, AvailableBalance, LedgerBalance, Status) VALUES (N'B2000000-0000-4000-8000-000000000004', N'B1000000-0000-4000-8000-000000000003', N'50200311209012', N'current', N'INR', 310500, 310500, N'active');
IF NOT EXISTS (SELECT 1 FROM dbo.BankAccounts WHERE AccountId = 'B2000000-0000-4000-8000-000000000005')
  INSERT INTO dbo.BankAccounts (AccountId, CustomerId, AccountNumber, AccountType, Currency, AvailableBalance, LedgerBalance, Status) VALUES (N'B2000000-0000-4000-8000-000000000005', N'B1000000-0000-4000-8000-000000000004', N'50200455106634', N'current', N'INR', 892300.25, 905300.25, N'active');
IF NOT EXISTS (SELECT 1 FROM dbo.BankAccounts WHERE AccountId = 'B2000000-0000-4000-8000-000000000006')
  INSERT INTO dbo.BankAccounts (AccountId, CustomerId, AccountNumber, AccountType, Currency, AvailableBalance, LedgerBalance, Status) VALUES (N'B2000000-0000-4000-8000-000000000006', N'B1000000-0000-4000-8000-000000000005', N'50100566302245', N'savings', N'INR', 64120, 64120, N'active');
IF NOT EXISTS (SELECT 1 FROM dbo.BankAccounts WHERE AccountId = 'B2000000-0000-4000-8000-000000000007')
  INSERT INTO dbo.BankAccounts (AccountId, CustomerId, AccountNumber, AccountType, Currency, AvailableBalance, LedgerBalance, Status) VALUES (N'B2000000-0000-4000-8000-000000000007', N'B1000000-0000-4000-8000-000000000005', N'60300566305510', N'fixed_deposit', N'INR', 500000, 500000, N'active');
-- BankTransactions
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000101')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000101', N'B2000000-0000-4000-8000-000000000001', '2026-11-02 10:15:00', N'Salary credit', 52000, N'credit', 53867.5);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000102')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000102', N'B2000000-0000-4000-8000-000000000001', '2026-11-04 15:15:00', N'UPI to Saravana Stores', 1240, N'debit', 52627.5);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000103')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000103', N'B2000000-0000-4000-8000-000000000001', '2026-11-06 10:15:00', N'ATM cash withdrawal', 5000, N'debit', 47627.5);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000104')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000104', N'B2000000-0000-4000-8000-000000000001', '2026-11-09 15:15:00', N'Electricity bill TANGEDCO', 1865, N'debit', 45762.5);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000105')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000105', N'B2000000-0000-4000-8000-000000000001', '2026-11-11 10:15:00', N'UPI from Priya', 2500, N'credit', 48262.5);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000106')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000106', N'B2000000-0000-4000-8000-000000000001', '2026-11-13 15:15:00', N'Amazon purchase', 3299, N'debit', 44963.5);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000107')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000107', N'B2000000-0000-4000-8000-000000000001', '2026-11-16 10:15:00', N'Mobile recharge', 299, N'debit', 44664.5);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000108')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000108', N'B2000000-0000-4000-8000-000000000001', '2026-11-18 15:15:00', N'Interest credit', 412.5, N'credit', 45077);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000109')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000109', N'B2000000-0000-4000-8000-000000000001', '2026-11-20 10:15:00', N'UPI to Zomato', 486, N'debit', 44591);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000110')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000110', N'B2000000-0000-4000-8000-000000000001', '2026-11-23 15:15:00', N'Insurance premium LIC', 4200, N'debit', 40391);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000111')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000111', N'B2000000-0000-4000-8000-000000000001', '2026-11-25 10:15:00', N'NEFT from Ramesh', 10000, N'credit', 50391);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000112')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000112', N'B2000000-0000-4000-8000-000000000001', '2026-11-27 15:15:00', N'POS Reliance Fresh', 2140.25, N'debit', 48250.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000201')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000201', N'B2000000-0000-4000-8000-000000000002', '2026-11-02 11:15:00', N'Salary credit', 52000, N'credit', 132516.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000202')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000202', N'B2000000-0000-4000-8000-000000000002', '2026-11-04 16:15:00', N'UPI to Saravana Stores', 1240, N'debit', 131276.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000203')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000203', N'B2000000-0000-4000-8000-000000000002', '2026-11-06 11:15:00', N'ATM cash withdrawal', 5000, N'debit', 126276.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000204')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000204', N'B2000000-0000-4000-8000-000000000002', '2026-11-09 16:15:00', N'Electricity bill TANGEDCO', 1865, N'debit', 124411.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000205')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000205', N'B2000000-0000-4000-8000-000000000002', '2026-11-11 11:15:00', N'UPI from Priya', 2500, N'credit', 126911.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000206')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000206', N'B2000000-0000-4000-8000-000000000002', '2026-11-13 16:15:00', N'Amazon purchase', 3299, N'debit', 123612.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000207')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000207', N'B2000000-0000-4000-8000-000000000002', '2026-11-16 11:15:00', N'Mobile recharge', 299, N'debit', 123313.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000208')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000208', N'B2000000-0000-4000-8000-000000000002', '2026-11-18 16:15:00', N'Interest credit', 412.5, N'credit', 123726.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000209')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000209', N'B2000000-0000-4000-8000-000000000002', '2026-11-20 11:15:00', N'UPI to Zomato', 486, N'debit', 123240.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000210')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000210', N'B2000000-0000-4000-8000-000000000002', '2026-11-23 16:15:00', N'Insurance premium LIC', 4200, N'debit', 119040.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000211')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000211', N'B2000000-0000-4000-8000-000000000002', '2026-11-25 11:15:00', N'NEFT from Ramesh', 10000, N'credit', 129040.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000212')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000212', N'B2000000-0000-4000-8000-000000000002', '2026-11-27 16:15:00', N'POS Reliance Fresh', 2140.25, N'debit', 126900);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000301')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000301', N'B2000000-0000-4000-8000-000000000003', '2026-11-02 12:15:00', N'Salary credit', 52000, N'credit', 29297.15);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000302')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000302', N'B2000000-0000-4000-8000-000000000003', '2026-11-04 17:15:00', N'UPI to Saravana Stores', 1240, N'debit', 28057.15);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000303')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000303', N'B2000000-0000-4000-8000-000000000003', '2026-11-06 12:15:00', N'ATM cash withdrawal', 5000, N'debit', 23057.15);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000304')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000304', N'B2000000-0000-4000-8000-000000000003', '2026-11-09 17:15:00', N'Electricity bill TANGEDCO', 1865, N'debit', 21192.15);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000305')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000305', N'B2000000-0000-4000-8000-000000000003', '2026-11-11 12:15:00', N'UPI from Priya', 2500, N'credit', 23692.15);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000306')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000306', N'B2000000-0000-4000-8000-000000000003', '2026-11-13 17:15:00', N'Amazon purchase', 3299, N'debit', 20393.15);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000307')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000307', N'B2000000-0000-4000-8000-000000000003', '2026-11-16 12:15:00', N'Mobile recharge', 299, N'debit', 20094.15);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000308')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000308', N'B2000000-0000-4000-8000-000000000003', '2026-11-18 17:15:00', N'Interest credit', 412.5, N'credit', 20506.65);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000309')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000309', N'B2000000-0000-4000-8000-000000000003', '2026-11-20 12:15:00', N'UPI to Zomato', 486, N'debit', 20020.65);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000310')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000310', N'B2000000-0000-4000-8000-000000000003', '2026-11-23 17:15:00', N'Insurance premium LIC', 4200, N'debit', 15820.65);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000311')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000311', N'B2000000-0000-4000-8000-000000000003', '2026-11-25 12:15:00', N'NEFT from Ramesh', 10000, N'credit', 25820.65);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000312')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000312', N'B2000000-0000-4000-8000-000000000003', '2026-11-27 17:15:00', N'POS Reliance Fresh', 2140.25, N'debit', 23680.4);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000401')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000401', N'B2000000-0000-4000-8000-000000000004', '2026-11-02 13:15:00', N'NEFT from Sri Balaji Stores', 42000, N'credit', 381510);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000402')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000402', N'B2000000-0000-4000-8000-000000000004', '2026-11-04 18:15:00', N'RTGS to Kaveri Textiles', 75000, N'debit', 306510);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000403')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000403', N'B2000000-0000-4000-8000-000000000004', '2026-11-06 13:15:00', N'GST payment', 18450, N'debit', 288060);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000404')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000404', N'B2000000-0000-4000-8000-000000000004', '2026-11-09 18:15:00', N'Cheque deposit 004512', 30500, N'credit', 318560);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000405')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000405', N'B2000000-0000-4000-8000-000000000004', '2026-11-11 13:15:00', N'UPI collection', 12850, N'credit', 331410);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000406')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000406', N'B2000000-0000-4000-8000-000000000004', '2026-11-13 18:15:00', N'Salary batch Nov 2026', 96000, N'debit', 235410);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000407')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000407', N'B2000000-0000-4000-8000-000000000004', '2026-11-16 13:15:00', N'NEFT from Murugan Agencies', 64000, N'credit', 299410);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000408')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000408', N'B2000000-0000-4000-8000-000000000004', '2026-11-18 18:15:00', N'Electricity bill TANGEDCO', 8420, N'debit', 290990);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000409')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000409', N'B2000000-0000-4000-8000-000000000004', '2026-11-20 13:15:00', N'Cash deposit branch', 25000, N'credit', 315990);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000410')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000410', N'B2000000-0000-4000-8000-000000000004', '2026-11-23 18:15:00', N'IMPS to Selvam Transport', 14200, N'debit', 301790);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000411')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000411', N'B2000000-0000-4000-8000-000000000004', '2026-11-25 13:15:00', N'UPI collection', 9300, N'credit', 311090);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000412')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000412', N'B2000000-0000-4000-8000-000000000004', '2026-11-27 18:15:00', N'Bank charges', 590, N'debit', 310500);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000501')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000501', N'B2000000-0000-4000-8000-000000000005', '2026-11-02 14:15:00', N'NEFT from Sri Balaji Stores', 42000, N'credit', 976310.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000502')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000502', N'B2000000-0000-4000-8000-000000000005', '2026-11-04 09:15:00', N'RTGS to Kaveri Textiles', 75000, N'debit', 901310.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000503')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000503', N'B2000000-0000-4000-8000-000000000005', '2026-11-06 14:15:00', N'GST payment', 18450, N'debit', 882860.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000504')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000504', N'B2000000-0000-4000-8000-000000000005', '2026-11-09 09:15:00', N'Cheque deposit 004512', 30500, N'credit', 913360.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000505')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000505', N'B2000000-0000-4000-8000-000000000005', '2026-11-11 14:15:00', N'UPI collection', 12850, N'credit', 926210.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000506')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000506', N'B2000000-0000-4000-8000-000000000005', '2026-11-13 09:15:00', N'Salary batch Nov 2026', 96000, N'debit', 830210.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000507')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000507', N'B2000000-0000-4000-8000-000000000005', '2026-11-16 14:15:00', N'NEFT from Murugan Agencies', 64000, N'credit', 894210.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000508')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000508', N'B2000000-0000-4000-8000-000000000005', '2026-11-18 09:15:00', N'Electricity bill TANGEDCO', 8420, N'debit', 885790.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000509')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000509', N'B2000000-0000-4000-8000-000000000005', '2026-11-20 14:15:00', N'Cash deposit branch', 25000, N'credit', 910790.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000510')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000510', N'B2000000-0000-4000-8000-000000000005', '2026-11-23 09:15:00', N'IMPS to Selvam Transport', 14200, N'debit', 896590.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000511')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000511', N'B2000000-0000-4000-8000-000000000005', '2026-11-25 14:15:00', N'UPI collection', 9300, N'credit', 905890.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000512')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000512', N'B2000000-0000-4000-8000-000000000005', '2026-11-27 09:15:00', N'Bank charges', 590, N'debit', 905300.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000601')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000601', N'B2000000-0000-4000-8000-000000000006', '2026-11-02 15:15:00', N'Salary credit', 52000, N'credit', 69736.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000602')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000602', N'B2000000-0000-4000-8000-000000000006', '2026-11-04 10:15:00', N'UPI to Saravana Stores', 1240, N'debit', 68496.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000603')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000603', N'B2000000-0000-4000-8000-000000000006', '2026-11-06 15:15:00', N'ATM cash withdrawal', 5000, N'debit', 63496.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000604')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000604', N'B2000000-0000-4000-8000-000000000006', '2026-11-09 10:15:00', N'Electricity bill TANGEDCO', 1865, N'debit', 61631.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000605')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000605', N'B2000000-0000-4000-8000-000000000006', '2026-11-11 15:15:00', N'UPI from Priya', 2500, N'credit', 64131.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000606')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000606', N'B2000000-0000-4000-8000-000000000006', '2026-11-13 10:15:00', N'Amazon purchase', 3299, N'debit', 60832.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000607')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000607', N'B2000000-0000-4000-8000-000000000006', '2026-11-16 15:15:00', N'Mobile recharge', 299, N'debit', 60533.75);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000608')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000608', N'B2000000-0000-4000-8000-000000000006', '2026-11-18 10:15:00', N'Interest credit', 412.5, N'credit', 60946.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000609')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000609', N'B2000000-0000-4000-8000-000000000006', '2026-11-20 15:15:00', N'UPI to Zomato', 486, N'debit', 60460.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000610')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000610', N'B2000000-0000-4000-8000-000000000006', '2026-11-23 10:15:00', N'Insurance premium LIC', 4200, N'debit', 56260.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000611')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000611', N'B2000000-0000-4000-8000-000000000006', '2026-11-25 15:15:00', N'NEFT from Ramesh', 10000, N'credit', 66260.25);
IF NOT EXISTS (SELECT 1 FROM dbo.BankTransactions WHERE TransactionId = 'B3000000-0000-4000-8000-000000000612')
  INSERT INTO dbo.BankTransactions (TransactionId, AccountId, PostedAt, Description, Amount, Direction, BalanceAfter) VALUES (N'B3000000-0000-4000-8000-000000000612', N'B2000000-0000-4000-8000-000000000006', '2026-11-27 10:15:00', N'POS Reliance Fresh', 2140.25, N'debit', 64120);
-- BankCards
IF NOT EXISTS (SELECT 1 FROM dbo.BankCards WHERE CardId = 'B4000000-0000-4000-8000-000000000001')
  INSERT INTO dbo.BankCards (CardId, CustomerId, AccountId, CardLast4, CardType, Network, Status, BlockReference, BlockReason, BlockedAt) VALUES (N'B4000000-0000-4000-8000-000000000001', N'B1000000-0000-4000-8000-000000000001', N'B2000000-0000-4000-8000-000000000001', N'4821', N'debit', N'RuPay', N'active', NULL, NULL, NULL);
IF NOT EXISTS (SELECT 1 FROM dbo.BankCards WHERE CardId = 'B4000000-0000-4000-8000-000000000002')
  INSERT INTO dbo.BankCards (CardId, CustomerId, AccountId, CardLast4, CardType, Network, Status, BlockReference, BlockReason, BlockedAt) VALUES (N'B4000000-0000-4000-8000-000000000002', N'B1000000-0000-4000-8000-000000000002', N'B2000000-0000-4000-8000-000000000002', N'7302', N'debit', N'Visa', N'active', NULL, NULL, NULL);
IF NOT EXISTS (SELECT 1 FROM dbo.BankCards WHERE CardId = 'B4000000-0000-4000-8000-000000000003')
  INSERT INTO dbo.BankCards (CardId, CustomerId, AccountId, CardLast4, CardType, Network, Status, BlockReference, BlockReason, BlockedAt) VALUES (N'B4000000-0000-4000-8000-000000000003', N'B1000000-0000-4000-8000-000000000003', N'B2000000-0000-4000-8000-000000000003', N'5566', N'debit', N'RuPay', N'active', NULL, NULL, NULL);
IF NOT EXISTS (SELECT 1 FROM dbo.BankCards WHERE CardId = 'B4000000-0000-4000-8000-000000000004')
  INSERT INTO dbo.BankCards (CardId, CustomerId, AccountId, CardLast4, CardType, Network, Status, BlockReference, BlockReason, BlockedAt) VALUES (N'B4000000-0000-4000-8000-000000000004', N'B1000000-0000-4000-8000-000000000003', NULL, N'9014', N'credit', N'Mastercard', N'active', NULL, NULL, NULL);
IF NOT EXISTS (SELECT 1 FROM dbo.BankCards WHERE CardId = 'B4000000-0000-4000-8000-000000000005')
  INSERT INTO dbo.BankCards (CardId, CustomerId, AccountId, CardLast4, CardType, Network, Status, BlockReference, BlockReason, BlockedAt) VALUES (N'B4000000-0000-4000-8000-000000000005', N'B1000000-0000-4000-8000-000000000004', N'B2000000-0000-4000-8000-000000000005', N'3318', N'debit', N'Visa', N'active', NULL, NULL, NULL);
IF NOT EXISTS (SELECT 1 FROM dbo.BankCards WHERE CardId = 'B4000000-0000-4000-8000-000000000006')
  INSERT INTO dbo.BankCards (CardId, CustomerId, AccountId, CardLast4, CardType, Network, Status, BlockReference, BlockReason, BlockedAt) VALUES (N'B4000000-0000-4000-8000-000000000006', N'B1000000-0000-4000-8000-000000000005', N'B2000000-0000-4000-8000-000000000006', N'6240', N'debit', N'RuPay', N'active', NULL, NULL, NULL);
IF NOT EXISTS (SELECT 1 FROM dbo.BankCards WHERE CardId = 'B4000000-0000-4000-8000-000000000007')
  INSERT INTO dbo.BankCards (CardId, CustomerId, AccountId, CardLast4, CardType, Network, Status, BlockReference, BlockReason, BlockedAt) VALUES (N'B4000000-0000-4000-8000-000000000007', N'B1000000-0000-4000-8000-000000000005', N'B2000000-0000-4000-8000-000000000006', N'1187', N'debit', N'RuPay', N'blocked', N'BLK-H2K9QW', N'lost', '2026-09-18 10:30:00');
-- BankLoans
IF NOT EXISTS (SELECT 1 FROM dbo.BankLoans WHERE LoanId = 'B6000000-0000-4000-8000-000000000001')
  INSERT INTO dbo.BankLoans (LoanId, CustomerId, LoanNumber, LoanType, OutstandingAmount, EmiAmount, NextEmiDate, Status) VALUES (N'B6000000-0000-4000-8000-000000000001', N'B1000000-0000-4000-8000-000000000003', N'HL0031120456', N'home_loan', 2845000, 28450, N'2026-12-05', N'active');
IF NOT EXISTS (SELECT 1 FROM dbo.BankLoans WHERE LoanId = 'B6000000-0000-4000-8000-000000000002')
  INSERT INTO dbo.BankLoans (LoanId, CustomerId, LoanNumber, LoanType, OutstandingAmount, EmiAmount, NextEmiDate, Status) VALUES (N'B6000000-0000-4000-8000-000000000002', N'B1000000-0000-4000-8000-000000000004', N'BL0045510987', N'business_loan', 640000, 21800, N'2026-12-10', N'active');
-- BankServiceRequests
IF NOT EXISTS (SELECT 1 FROM dbo.BankServiceRequests WHERE RequestId = 'B5000000-0000-4000-8000-000000000001')
  INSERT INTO dbo.BankServiceRequests (RequestId, Reference, CustomerId, AccountId, Kind, Status, DetailsJson, Channel, CreatedAt, UpdatedAt) VALUES (N'B5000000-0000-4000-8000-000000000001', N'SR-4KD72P', N'B1000000-0000-4000-8000-000000000002', N'B2000000-0000-4000-8000-000000000002', N'cheque_book', N'open', N'{"leaves":25}', N'branch', '2026-11-28 11:05:00', '2026-11-28 11:05:00');
GO
