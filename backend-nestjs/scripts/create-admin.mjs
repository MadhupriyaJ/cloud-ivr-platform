#!/usr/bin/env node
/**
 * Create the first Super Admin (or reset one's password).
 *
 * The password is read from the environment of YOUR shell, never from a
 * file in the repo:
 *
 *   PowerShell:
 *     $env:ADMIN_EMAIL="you@hospital.in"; $env:ADMIN_NAME="Your Name"
 *     $env:ADMIN_PASSWORD = Read-Host -AsSecureString | ConvertFrom-SecureString -AsPlainText
 *     npm run auth:create-admin
 *     Remove-Item Env:ADMIN_PASSWORD
 *
 *   bash:
 *     read -rs ADMIN_PASSWORD; export ADMIN_PASSWORD
 *     ADMIN_EMAIL=you@hospital.in ADMIN_NAME="Your Name" npm run auth:create-admin
 *
 * Add --reset-password to set a new password for an existing Super Admin.
 * Requires `npm run build` and database/mssql/006_auth_rbac.sql applied.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sql from 'mssql';

const here = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(here, '..', '.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([\w.-]+)\s*=\s*(.*)?\s*$/.exec(line);
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = (match[2] || '').replace(/^(['"])(.*)\1$/, '$2');
  }
}

const dist = pathToFileURL(resolve(here, '..', 'dist', 'modules', 'auth', 'auth-crypto.js')).href;
const { hashPassword, passwordProblems } = await import(dist);

const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const name = String(process.env.ADMIN_NAME || 'Super Admin').trim();
const password = String(process.env.ADMIN_PASSWORD || '');
const resetPassword = process.argv.includes('--reset-password');

if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
  console.error('Set ADMIN_EMAIL to a valid email address.');
  process.exit(1);
}
const problems = passwordProblems(password, email);
if (problems.length) {
  console.error(`ADMIN_PASSWORD is not acceptable:\n - ${problems.join('\n - ')}`);
  process.exit(1);
}

const bool = (value, fallback) => (value === undefined ? fallback : ['true', 'yes', '1'].includes(String(value).trim().toLowerCase()));
const pool = await sql.connect({
  server: process.env.MSSQL_HOST || 'localhost',
  port: Number(process.env.MSSQL_PORT || 1433),
  user: process.env.MSSQL_USERNAME,
  password: process.env.MSSQL_PASSWORD,
  database: process.env.MSSQL_DATABASE || 'ivr_platform',
  options: { enableArithAbort: true, encrypt: bool(process.env.MSSQL_ENCRYPT, false), trustServerCertificate: bool(process.env.MSSQL_TRUST_SERVER_CERTIFICATE, false) },
});

try {
  const role = await pool.request().query("SELECT TOP 1 RoleId FROM Roles WHERE RoleCode = 'super_admin'");
  if (!role.recordset.length) throw new Error('Role super_admin not found. Run database/mssql/006_auth_rbac.sql first.');
  const roleId = role.recordset[0].RoleId;

  const existing = await pool.request().input('email', sql.NVarChar(180), email).query('SELECT UserId, RoleId FROM Users WHERE Email = @email');
  const passwordHash = await hashPassword(password);

  if (existing.recordset.length) {
    if (!resetPassword) {
      throw new Error(`A user with ${email} already exists. Use --reset-password to set a new password.`);
    }
    if (String(existing.recordset[0].RoleId).toLowerCase() !== String(roleId).toLowerCase()) {
      throw new Error(`${email} exists but is not a Super Admin; change roles from the Users page instead.`);
    }
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, existing.recordset[0].UserId)
      .input('hash', sql.NVarChar(255), passwordHash)
      .query('UPDATE Users SET PasswordHash = @hash, PasswordChangedAt = SYSUTCDATETIME(), FailedLoginCount = 0, LockedUntil = NULL, IsActive = 1, UpdatedAt = SYSUTCDATETIME() WHERE UserId = @id');
    await pool.request().input('id', sql.UniqueIdentifier, existing.recordset[0].UserId)
      .query("UPDATE RefreshTokens SET RevokedAt = SYSUTCDATETIME(), RevokedReason = 'password_reset_cli' WHERE UserId = @id AND RevokedAt IS NULL");
    console.log(`Password reset for Super Admin ${email}.`);
  } else {
    await pool
      .request()
      .input('name', sql.NVarChar(120), name)
      .input('email', sql.NVarChar(180), email)
      .input('hash', sql.NVarChar(255), passwordHash)
      .input('roleId', sql.UniqueIdentifier, roleId)
      .query('INSERT INTO Users (Name, Email, PasswordHash, RoleId, IsActive, PasswordChangedAt) VALUES (@name, @email, @hash, @roleId, 1, SYSUTCDATETIME())');
    console.log(`Super Admin ${email} created. Sign in at /auth/login.`);
  }
  await pool
    .request()
    .input('email', sql.NVarChar(120), email)
    .query("INSERT INTO AuditLogs (ActorType, ActorId, ActionName, EntityType, EntityId, Category) VALUES ('system', 'create-admin-cli', 'users.create_admin_cli', 'user', @email, 'admin')")
    .catch(() => undefined);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await pool.close();
}
