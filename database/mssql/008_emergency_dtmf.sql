/* ─────────────────────────────────────────────────────────────
   008 — Emergency fallback and DTMF menu configuration
   Additive and idempotent.
   ───────────────────────────────────────────────────────────── */

/* 1. Per-number emergency destination (falls back to TELEPHONY_EMERGENCY_NUMBER) */
IF COL_LENGTH('PhoneNumbers', 'EmergencyNumber') IS NULL
    ALTER TABLE PhoneNumbers ADD EmergencyNumber NVARCHAR(32) NULL;
GO

/* 2. DTMF menu (JSON, see docs/DTMF_CONFIGURATION.md); NULL = built-in default menu */
IF COL_LENGTH('PhoneNumbers', 'DtmfMenuJson') IS NULL
    ALTER TABLE PhoneNumbers ADD DtmfMenuJson NVARCHAR(MAX) NULL;
GO
/* ai_first: the assistant answers and keys work during the call; menu_first: keypad menu first */
IF COL_LENGTH('PhoneNumbers', 'MenuMode') IS NULL
    ALTER TABLE PhoneNumbers ADD MenuMode NVARCHAR(20) NULL;
GO

/* 3. What happened to the call when the AI could not keep it */
IF COL_LENGTH('CallSessions', 'IsEmergency') IS NULL
    ALTER TABLE CallSessions ADD IsEmergency BIT NOT NULL CONSTRAINT DF_CallSessions_IsEmergency DEFAULT 0;
GO
IF COL_LENGTH('CallSessions', 'EmergencyRoutedAt') IS NULL
    ALTER TABLE CallSessions ADD EmergencyRoutedAt DATETIME2 NULL;
GO
IF COL_LENGTH('CallSessions', 'FallbackReason') IS NULL
    ALTER TABLE CallSessions ADD FallbackReason NVARCHAR(80) NULL;
GO
IF COL_LENGTH('CallSessions', 'FallbackAt') IS NULL
    ALTER TABLE CallSessions ADD FallbackAt DATETIME2 NULL;
GO
IF COL_LENGTH('CallSessions', 'MenuSelection') IS NULL
    ALTER TABLE CallSessions ADD MenuSelection NVARCHAR(20) NULL;
GO
