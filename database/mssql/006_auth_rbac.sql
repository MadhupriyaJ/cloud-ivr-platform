/* ─────────────────────────────────────────────────────────────
   006 — Staff authentication and role-based access control
   Additive and idempotent: safe to run more than once, never drops data.
   Uses the Users / Roles tables created by 001_initial_schema.sql.
   ───────────────────────────────────────────────────────────── */

/* 1. Users: lockout, login history fields, link to an Agents row */
IF COL_LENGTH('Users', 'FailedLoginCount') IS NULL
    ALTER TABLE Users ADD FailedLoginCount INT NOT NULL CONSTRAINT DF_Users_FailedLoginCount DEFAULT 0;
GO
IF COL_LENGTH('Users', 'LockedUntil') IS NULL
    ALTER TABLE Users ADD LockedUntil DATETIME2 NULL;
GO
IF COL_LENGTH('Users', 'LastLoginAt') IS NULL
    ALTER TABLE Users ADD LastLoginAt DATETIME2 NULL;
GO
IF COL_LENGTH('Users', 'PasswordChangedAt') IS NULL
    ALTER TABLE Users ADD PasswordChangedAt DATETIME2 NULL;
GO
IF COL_LENGTH('Users', 'MustChangePassword') IS NULL
    ALTER TABLE Users ADD MustChangePassword BIT NOT NULL CONSTRAINT DF_Users_MustChangePassword DEFAULT 0;
GO
IF COL_LENGTH('Users', 'AgentId') IS NULL
    ALTER TABLE Users ADD AgentId UNIQUEIDENTIFIER NULL;
GO

/* 2. Roles: stable code used by the permission matrix in auth/permissions.ts */
IF COL_LENGTH('Roles', 'RoleCode') IS NULL
    ALTER TABLE Roles ADD RoleCode NVARCHAR(40) NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_Roles_RoleCode' AND object_id = OBJECT_ID('Roles'))
    CREATE UNIQUE INDEX UX_Roles_RoleCode ON Roles (RoleCode) WHERE RoleCode IS NOT NULL;
GO

MERGE Roles AS target
USING (VALUES
    ('super_admin',    'Super Admin',       'Full access, including other administrators and system settings'),
    ('hospital_admin', 'Hospital Admin',    'Configures the hospital IVR, staff accounts and directory'),
    ('supervisor',     'Supervisor',        'Runs the call centre: escalations, agents, transcripts, recordings'),
    ('agent',          'Call Center Agent', 'Takes escalated calls and helps callers with appointments'),
    ('receptionist',   'Receptionist',      'Front desk: patients, appointments, bills'),
    ('doctor',         'Doctor',            'Reads the doctor directory and appointments')
) AS source (RoleCode, RoleName, Description)
ON target.RoleCode = source.RoleCode OR (target.RoleCode IS NULL AND target.RoleName = source.RoleName)
WHEN MATCHED THEN
    UPDATE SET RoleCode = source.RoleCode, Description = source.Description
WHEN NOT MATCHED THEN
    INSERT (RoleName, RoleCode, Description) VALUES (source.RoleName, source.RoleCode, source.Description);
GO

/* 3. Refresh tokens: only a SHA-256 hash is stored; one family per login */
IF OBJECT_ID('RefreshTokens', 'U') IS NULL
CREATE TABLE RefreshTokens (
    TokenId           UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWID(),
    UserId            UNIQUEIDENTIFIER NOT NULL,
    FamilyId          UNIQUEIDENTIFIER NOT NULL,
    TokenHash         CHAR(64)      NOT NULL,
    ExpiresAt         DATETIME2     NOT NULL,
    CreatedAt         DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
    LastUsedAt        DATETIME2     NULL,
    RevokedAt         DATETIME2     NULL,
    RevokedReason     NVARCHAR(80)  NULL,
    ReplacedByTokenId UNIQUEIDENTIFIER NULL,
    CreatedByIp       NVARCHAR(64)  NULL,
    UserAgent         NVARCHAR(255) NULL,
    CONSTRAINT FK_RefreshTokens_Users FOREIGN KEY (UserId) REFERENCES Users(UserId)
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_RefreshTokens_TokenHash' AND object_id = OBJECT_ID('RefreshTokens'))
    CREATE UNIQUE INDEX UX_RefreshTokens_TokenHash ON RefreshTokens (TokenHash);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_RefreshTokens_Family' AND object_id = OBJECT_ID('RefreshTokens'))
    CREATE INDEX IX_RefreshTokens_Family ON RefreshTokens (FamilyId);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_RefreshTokens_User' AND object_id = OBJECT_ID('RefreshTokens'))
    CREATE INDEX IX_RefreshTokens_User ON RefreshTokens (UserId, RevokedAt);
GO

/* 4. Password reset tokens: single use, hashed, short expiry */
IF OBJECT_ID('PasswordResetTokens', 'U') IS NULL
CREATE TABLE PasswordResetTokens (
    ResetId     UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWID(),
    UserId      UNIQUEIDENTIFIER NOT NULL,
    TokenHash   CHAR(64)     NOT NULL,
    ExpiresAt   DATETIME2    NOT NULL,
    UsedAt      DATETIME2    NULL,
    CreatedAt   DATETIME2    NOT NULL DEFAULT SYSUTCDATETIME(),
    RequestedBy NVARCHAR(40) NOT NULL DEFAULT 'self',  -- self | admin
    CONSTRAINT FK_PasswordResetTokens_Users FOREIGN KEY (UserId) REFERENCES Users(UserId)
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_PasswordResetTokens_TokenHash' AND object_id = OBJECT_ID('PasswordResetTokens'))
    CREATE UNIQUE INDEX UX_PasswordResetTokens_TokenHash ON PasswordResetTokens (TokenHash);
GO
