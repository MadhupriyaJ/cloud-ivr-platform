/* ─────────────────────────────────────────────────────────────
   007 — Audit trail and data protection (DPDP)
   Additive and idempotent. Extends AuditLogs from 001_initial_schema.sql.
   ───────────────────────────────────────────────────────────── */

/* 1. AuditLogs: who (role), result, request correlation, source */
IF COL_LENGTH('AuditLogs', 'ActorRole') IS NULL
    ALTER TABLE AuditLogs ADD ActorRole NVARCHAR(40) NULL;
GO
IF COL_LENGTH('AuditLogs', 'Outcome') IS NULL
    ALTER TABLE AuditLogs ADD Outcome NVARCHAR(20) NOT NULL CONSTRAINT DF_AuditLogs_Outcome DEFAULT 'success';
GO
IF COL_LENGTH('AuditLogs', 'CorrelationId') IS NULL
    ALTER TABLE AuditLogs ADD CorrelationId NVARCHAR(100) NULL;
GO
IF COL_LENGTH('AuditLogs', 'SourceIp') IS NULL
    ALTER TABLE AuditLogs ADD SourceIp NVARCHAR(64) NULL;
GO
IF COL_LENGTH('AuditLogs', 'UserAgent') IS NULL
    ALTER TABLE AuditLogs ADD UserAgent NVARCHAR(255) NULL;
GO
IF COL_LENGTH('AuditLogs', 'Category') IS NULL
    ALTER TABLE AuditLogs ADD Category NVARCHAR(40) NOT NULL CONSTRAINT DF_AuditLogs_Category DEFAULT 'data_access';
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_AuditLogs_CreatedAt' AND object_id = OBJECT_ID('AuditLogs'))
    CREATE INDEX IX_AuditLogs_CreatedAt ON AuditLogs (CreatedAt DESC);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_AuditLogs_Entity' AND object_id = OBJECT_ID('AuditLogs'))
    CREATE INDEX IX_AuditLogs_Entity ON AuditLogs (EntityType, EntityId);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_AuditLogs_Actor' AND object_id = OBJECT_ID('AuditLogs'))
    CREATE INDEX IX_AuditLogs_Actor ON AuditLogs (ActorId, CreatedAt DESC);
GO

/* 2. Retention policy per data type (days; NULL = keep) */
IF OBJECT_ID('DataRetentionPolicies', 'U') IS NULL
CREATE TABLE DataRetentionPolicies (
    DataType      NVARCHAR(60)  NOT NULL PRIMARY KEY,
    RetentionDays INT           NULL,
    Description   NVARCHAR(255) NULL,
    UpdatedAt     DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedBy     NVARCHAR(120) NULL
);
GO

/* Defaults are placeholders for the hospital's legal review, not advice. */
MERGE DataRetentionPolicies AS target
USING (VALUES
    ('transcripts',      365,  'Caller and assistant transcript lines (ConversationMessages)'),
    ('call_recordings',  90,   'Call audio held at Twilio'),
    ('call_sessions',    730,  'Call log rows (numbers are masked when purged)'),
    ('audit_logs',       2555, 'Audit trail (7 years)'),
    ('notification_log', 365,  'SMS / reminder delivery records'),
    ('otp_challenges',   30,   'One-time passcodes (hashes only)'),
    ('report_links',     30,   'Expired lab report links')
) AS source (DataType, RetentionDays, Description)
ON target.DataType = source.DataType
WHEN NOT MATCHED THEN
    INSERT (DataType, RetentionDays, Description) VALUES (source.DataType, source.RetentionDays, source.Description);
GO

/* 3. Consent and privacy metadata for patients registered by the IVR or staff */
IF COL_LENGTH('Patients', 'ConsentRecordedAt') IS NULL
    ALTER TABLE dbo.Patients ADD ConsentRecordedAt DATETIME2 NULL;
GO
IF COL_LENGTH('Patients', 'ConsentSource') IS NULL
    ALTER TABLE dbo.Patients ADD ConsentSource NVARCHAR(40) NULL;   -- ivr_call | front_desk | web
GO
IF COL_LENGTH('Patients', 'PrivacyNoticeVersion') IS NULL
    ALTER TABLE dbo.Patients ADD PrivacyNoticeVersion NVARCHAR(40) NULL;
GO
IF COL_LENGTH('Patients', 'ErasureRequestedAt') IS NULL
    ALTER TABLE dbo.Patients ADD ErasureRequestedAt DATETIME2 NULL;
GO

/* 4. Transcript lines that were masked before storage */
IF COL_LENGTH('ConversationMessages', 'IsMasked') IS NULL
    ALTER TABLE ConversationMessages ADD IsMasked BIT NOT NULL CONSTRAINT DF_ConversationMessages_IsMasked DEFAULT 0;
GO
