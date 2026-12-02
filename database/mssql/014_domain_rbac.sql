/*
 * 014_domain_rbac.sql — one platform, many domains (a hospital, a bank, ...).
 *
 * - Users.DomainId: the one domain a staff user works in. NULL only for the
 *   super admin, who runs the platform and sees every domain. The app treats a
 *   non-super-admin without a domain as seeing nothing (fail closed).
 * - Agents.DomainId: whose callers an agent takes. NULL = shared pool.
 * - New banking roles: Bank Admin, Bank Officer.
 *
 * Existing non-super-admin users and agents are placed in the hospital domain
 * (DomainCode 'hospital'), the only domain that had staff before this change.
 *
 * Idempotent: safe to run more than once.
 */

IF COL_LENGTH('Users', 'DomainId') IS NULL
    ALTER TABLE Users ADD DomainId UNIQUEIDENTIFIER NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_Users_Domains')
    ALTER TABLE Users ADD CONSTRAINT FK_Users_Domains FOREIGN KEY (DomainId) REFERENCES Domains (DomainId);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_Users_DomainId' AND object_id = OBJECT_ID('Users'))
    CREATE INDEX IX_Users_DomainId ON Users (DomainId);
GO

IF COL_LENGTH('Agents', 'DomainId') IS NULL
    ALTER TABLE Agents ADD DomainId UNIQUEIDENTIFIER NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_Agents_Domains')
    ALTER TABLE Agents ADD CONSTRAINT FK_Agents_Domains FOREIGN KEY (DomainId) REFERENCES Domains (DomainId);
GO

MERGE Roles AS target
USING (VALUES
    (N'Bank Admin', N'bank_admin', N'Manages one bank''s IVR, users and agents'),
    (N'Bank Officer', N'bank_officer', N'Handles bank customers'' service requests and card blocks')
) AS source (RoleName, RoleCode, Description)
ON target.RoleCode = source.RoleCode
WHEN MATCHED THEN
    UPDATE SET RoleName = source.RoleName, Description = source.Description
WHEN NOT MATCHED THEN
    INSERT (RoleName, RoleCode, Description) VALUES (source.RoleName, source.RoleCode, source.Description);
GO

/* Staff who existed before domains had users: they worked for the hospital. */
DECLARE @hospital UNIQUEIDENTIFIER = (SELECT TOP 1 DomainId FROM Domains WHERE DomainCode = 'hospital');
IF @hospital IS NOT NULL
BEGIN
    UPDATE u SET DomainId = @hospital
    FROM Users u
    JOIN Roles r ON r.RoleId = u.RoleId
    WHERE u.DomainId IS NULL AND ISNULL(r.RoleCode, '') <> 'super_admin';

    UPDATE Agents SET DomainId = @hospital WHERE DomainId IS NULL;
END
GO
