/*
 * 015_domain_data.sql — every hospital keeps its own data, and every domain
 * may have its own connection to its client's system.
 *
 * - Patients.DomainId: the hospital a patient registered with. The same mobile
 *   at two hospitals is two separate patients. (Doctors and Departments already
 *   have DomainId; appointments belong to their doctor's hospital.)
 * - NotificationLog.DomainId, ReportAccessLinks.DomainId: which hospital a
 *   reminder or a lab report link belongs to.
 * - DomainIntegrations: per-domain connection to a hospital's HMS or a bank's
 *   core banking system (secrets stored encrypted by the application).
 *
 * Existing rows belong to the first hospital, DomainCode 'hospital'.
 * Idempotent: safe to run more than once.
 */

IF COL_LENGTH('Patients', 'DomainId') IS NULL
    ALTER TABLE Patients ADD DomainId UNIQUEIDENTIFIER NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_Patients_Domains')
    ALTER TABLE Patients ADD CONSTRAINT FK_Patients_Domains FOREIGN KEY (DomainId) REFERENCES Domains (DomainId);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_Patients_DomainId_PhoneNumber' AND object_id = OBJECT_ID('Patients'))
    CREATE INDEX IX_Patients_DomainId_PhoneNumber ON Patients (DomainId, PhoneNumber);
GO

IF OBJECT_ID('NotificationLog') IS NOT NULL AND COL_LENGTH('NotificationLog', 'DomainId') IS NULL
    ALTER TABLE NotificationLog ADD DomainId UNIQUEIDENTIFIER NULL;
GO

IF OBJECT_ID('ReportAccessLinks') IS NOT NULL AND COL_LENGTH('ReportAccessLinks', 'DomainId') IS NULL
    ALTER TABLE ReportAccessLinks ADD DomainId UNIQUEIDENTIFIER NULL;
GO

IF OBJECT_ID('DomainIntegrations') IS NULL
BEGIN
    CREATE TABLE DomainIntegrations (
        DomainId UNIQUEIDENTIFIER NOT NULL PRIMARY KEY,
        Provider NVARCHAR(20) NOT NULL,          -- 'http' (client system) | 'builtin' (platform tables / mock)
        BaseUrl NVARCHAR(500) NULL,
        AuthType NVARCHAR(20) NULL,              -- api_key | bearer | oauth2
        ApiKeyHeader NVARCHAR(80) NULL,
        TokenUrl NVARCHAR(500) NULL,
        ClientId NVARCHAR(200) NULL,
        Scope NVARCHAR(200) NULL,
        TimeoutMs INT NULL,
        Retries INT NULL,
        SecretsCiphertext NVARCHAR(MAX) NULL,    -- AES-256-GCM, key INTEGRATION_SECRETS_KEY
        UpdatedAt DATETIME2 NOT NULL CONSTRAINT DF_DomainIntegrations_UpdatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy NVARCHAR(180) NULL,
        CONSTRAINT FK_DomainIntegrations_Domains FOREIGN KEY (DomainId) REFERENCES Domains (DomainId)
    );
END
GO

/* Everything before this migration belongs to the first hospital. */
DECLARE @hospital UNIQUEIDENTIFIER = (SELECT TOP 1 DomainId FROM Domains WHERE DomainCode = 'hospital');
IF @hospital IS NOT NULL
BEGIN
    UPDATE Patients SET DomainId = @hospital WHERE DomainId IS NULL;
    IF OBJECT_ID('NotificationLog') IS NOT NULL
        EXEC sp_executesql N'UPDATE NotificationLog SET DomainId = @d WHERE DomainId IS NULL', N'@d UNIQUEIDENTIFIER', @d = @hospital;
    IF OBJECT_ID('ReportAccessLinks') IS NOT NULL
        EXEC sp_executesql N'UPDATE ReportAccessLinks SET DomainId = @d WHERE DomainId IS NULL', N'@d UNIQUEIDENTIFIER', @d = @hospital;
END
GO
