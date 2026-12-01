/* ─────────────────────────────────────────────────────────────
   009 — Call recording with consent
   Additive and idempotent.
   ───────────────────────────────────────────────────────────── */

/* off (default) | consent_required (caller must press 1 to allow) */
IF COL_LENGTH('PhoneNumbers', 'RecordingMode') IS NULL
    ALTER TABLE PhoneNumbers ADD RecordingMode NVARCHAR(30) NULL;
GO

/* Consent decision per call: granted | declined | no_response */
IF COL_LENGTH('CallSessions', 'RecordingConsent') IS NULL
    ALTER TABLE CallSessions ADD RecordingConsent NVARCHAR(20) NULL;
GO
IF COL_LENGTH('CallSessions', 'RecordingConsentAt') IS NULL
    ALTER TABLE CallSessions ADD RecordingConsentAt DATETIME2 NULL;
GO
/* dtmf | speech | timeout */
IF COL_LENGTH('CallSessions', 'RecordingConsentMethod') IS NULL
    ALTER TABLE CallSessions ADD RecordingConsentMethod NVARCHAR(20) NULL;
GO

/* Recordings are stored at Twilio; this table holds metadata only (no audio, no media URL). */
IF OBJECT_ID('CallRecordings', 'U') IS NULL
CREATE TABLE CallRecordings (
    RecordingId      UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWID(),
    CallSid          NVARCHAR(120) NOT NULL,
    RecordingSid     NVARCHAR(64)  NOT NULL,
    Status           NVARCHAR(30)  NOT NULL,          -- in-progress | completed | absent | failed | deleted
    DurationSeconds  INT NULL,
    Channels         INT NULL,
    StorageProvider  NVARCHAR(30)  NOT NULL DEFAULT 'twilio',
    StartedAt        DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    CompletedAt      DATETIME2 NULL,
    DeletedAt        DATETIME2 NULL,
    DeletedBy        NVARCHAR(120) NULL,
    DeleteReason     NVARCHAR(80)  NULL,
    CreatedAt        DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedAt        DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_CallRecordings_RecordingSid' AND object_id = OBJECT_ID('CallRecordings'))
    CREATE UNIQUE INDEX UX_CallRecordings_RecordingSid ON CallRecordings (RecordingSid);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_CallRecordings_CallSid' AND object_id = OBJECT_ID('CallRecordings'))
    CREATE INDEX IX_CallRecordings_CallSid ON CallRecordings (CallSid);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_CallRecordings_CreatedAt' AND object_id = OBJECT_ID('CallRecordings'))
    CREATE INDEX IX_CallRecordings_CreatedAt ON CallRecordings (CreatedAt);
GO
