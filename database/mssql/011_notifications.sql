/* ─────────────────────────────────────────────────────────────
   011 — Outbound notifications (appointment reminders)
   Additive and idempotent.
   ───────────────────────────────────────────────────────────── */

IF OBJECT_ID('NotificationLog', 'U') IS NULL
CREATE TABLE NotificationLog (
    NotificationId  UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWID(),
    DedupeKey       NVARCHAR(200) NOT NULL,           -- one notification per key, ever
    NotificationType NVARCHAR(40) NOT NULL,           -- appointment_reminder | ...
    Channel         NVARCHAR(10)  NOT NULL,           -- sms | voice
    PatientId       NVARCHAR(64)  NULL,
    AppointmentId   NVARCHAR(64)  NULL,
    ToNumber        NVARCHAR(32)  NULL,
    Body            NVARCHAR(700) NULL,
    DltTemplateId   NVARCHAR(40)  NULL,
    Status          NVARCHAR(30)  NOT NULL,           -- queued | sending | sent | delivered | undelivered | failed | skipped
    StatusReason    NVARCHAR(200) NULL,
    ProviderSid     NVARCHAR(64)  NULL,
    Attempts        INT NOT NULL DEFAULT 0,
    ScheduledFor    DATETIME2 NOT NULL,
    NextAttemptAt   DATETIME2 NULL,
    SentAt          DATETIME2 NULL,
    DeliveredAt     DATETIME2 NULL,
    CreatedAt       DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedAt       DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_NotificationLog_DedupeKey' AND object_id = OBJECT_ID('NotificationLog'))
    CREATE UNIQUE INDEX UX_NotificationLog_DedupeKey ON NotificationLog (DedupeKey);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_NotificationLog_Due' AND object_id = OBJECT_ID('NotificationLog'))
    CREATE INDEX IX_NotificationLog_Due ON NotificationLog (Status, NextAttemptAt);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_NotificationLog_ProviderSid' AND object_id = OBJECT_ID('NotificationLog'))
    CREATE INDEX IX_NotificationLog_ProviderSid ON NotificationLog (ProviderSid);
GO

/* Patient notification preferences */
IF COL_LENGTH('Patients', 'SmsOptIn') IS NULL
    ALTER TABLE dbo.Patients ADD SmsOptIn BIT NOT NULL CONSTRAINT DF_Patients_SmsOptIn DEFAULT 1;
GO
IF COL_LENGTH('Patients', 'VoiceReminderOptIn') IS NULL
    ALTER TABLE dbo.Patients ADD VoiceReminderOptIn BIT NOT NULL CONSTRAINT DF_Patients_VoiceReminderOptIn DEFAULT 0;
GO
IF COL_LENGTH('Patients', 'OptedOutAt') IS NULL
    ALTER TABLE dbo.Patients ADD OptedOutAt DATETIME2 NULL;
GO
