/* ─────────────────────────────────────────────────────────────
   010 — Lab report OTP and secure links
   Additive and idempotent. Only hashes of codes and tokens are stored.
   ───────────────────────────────────────────────────────────── */

IF OBJECT_ID('OtpChallenges', 'U') IS NULL
CREATE TABLE OtpChallenges (
    ChallengeId     UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWID(),
    PatientId       NVARCHAR(64)  NOT NULL,         -- HMS patient id (may not be a GUID for external HMS)
    Purpose         NVARCHAR(40)  NOT NULL,         -- lab_report
    CodeHash        CHAR(64)      NOT NULL,
    ConversationId  UNIQUEIDENTIFIER NULL,
    Attempts        INT NOT NULL DEFAULT 0,
    ExpiresAt       DATETIME2 NOT NULL,
    VerifiedAt      DATETIME2 NULL,
    CreatedAt       DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_OtpChallenges_Patient' AND object_id = OBJECT_ID('OtpChallenges'))
    CREATE INDEX IX_OtpChallenges_Patient ON OtpChallenges (PatientId, CreatedAt DESC);
GO

IF OBJECT_ID('ReportAccessLinks', 'U') IS NULL
CREATE TABLE ReportAccessLinks (
    LinkId          UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWID(),
    TokenHash       CHAR(64)      NOT NULL,
    PatientId       NVARCHAR(64)  NOT NULL,
    PatientCode     NVARCHAR(64)  NOT NULL,
    ConversationId  UNIQUEIDENTIFIER NULL,
    ExpiresAt       DATETIME2 NOT NULL,
    MaxViews        INT NOT NULL DEFAULT 3,
    ViewCount       INT NOT NULL DEFAULT 0,
    FailedChecks    INT NOT NULL DEFAULT 0,
    RevokedAt       DATETIME2 NULL,
    LastViewedAt    DATETIME2 NULL,
    CreatedAt       DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_ReportAccessLinks_TokenHash' AND object_id = OBJECT_ID('ReportAccessLinks'))
    CREATE UNIQUE INDEX UX_ReportAccessLinks_TokenHash ON ReportAccessLinks (TokenHash);
GO
