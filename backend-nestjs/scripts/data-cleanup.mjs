#!/usr/bin/env node
/**
 * Report (default) or fix data written before phone validation and the
 * booking lock existed.
 *
 *   node scripts/data-cleanup.mjs           # report only, changes nothing
 *   node scripts/data-cleanup.mjs --apply   # apply the safe fixes below
 *
 * --apply does, in one transaction:
 *   1. Duplicate active bookings (same patient, doctor, date, time): keeps the
 *      oldest, marks the extra copies 'cancelled' and returns their slots.
 *   2. Valid phone numbers in other formats → +91XXXXXXXXXX.
 * It never deletes rows. Invalid numbers and patients sharing one mobile are
 * only reported: a person must decide which record is right.
 * Take a database backup before --apply on any shared database.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sql from 'mssql';

const here = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(here, '..', '.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([\w.-]+)\s*=\s*(.*)?\s*$/.exec(line);
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = (match[2] || '').replace(/^(['"])(.*)\1$/, '$2');
  }
}
const APPLY = process.argv.includes('--apply');
const bool = (value, fallback) => (value === undefined ? fallback : ['true', 'yes', '1'].includes(String(value).trim().toLowerCase()));

function normalizeIndianMobile(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  let national = digits;
  if (national.length === 12 && national.startsWith('91')) national = national.slice(2);
  else if (national.length === 11 && national.startsWith('0')) national = national.slice(1);
  return national.length === 10 && /^[6-9]/.test(national) ? `+91${national}` : null;
}
const mask = (value) => String(value || '').replace(/\d(?=\d{4})/g, '*');

const pool = await sql.connect({
  server: process.env.MSSQL_HOST || 'localhost',
  port: Number(process.env.MSSQL_PORT || 1433),
  user: process.env.MSSQL_USERNAME,
  password: process.env.MSSQL_PASSWORD,
  database: process.env.MSSQL_DATABASE || 'ivr_platform',
  options: { enableArithAbort: true, encrypt: bool(process.env.MSSQL_ENCRYPT, false), trustServerCertificate: bool(process.env.MSSQL_TRUST_SERVER_CERTIFICATE, false) },
});

try {
  const duplicates = (
    await pool.request().query(`
      SELECT a.AppointmentId, a.AppointmentCode, a.PatientId, a.DoctorId, a.CreatedAt,
             CONVERT(varchar(10), a.AppointmentDate, 23) AS AppointmentDate, CONVERT(varchar(5), a.AppointmentTime, 108) AS AppointmentTime,
             ROW_NUMBER() OVER (PARTITION BY a.PatientId, a.DoctorId, a.AppointmentDate, CONVERT(varchar(5), a.AppointmentTime, 108) ORDER BY a.CreatedAt, a.AppointmentId) AS copy
        FROM dbo.Appointments a
       WHERE a.AppointmentStatus IN ('booked', 'rescheduled')`)
  ).recordset.filter((row) => row.copy > 1);

  const patients = (await pool.request().query('SELECT PatientId, PatientCode, FullName, PhoneNumber FROM dbo.Patients')).recordset;
  const toNormalize = [];
  const invalid = [];
  const byMobile = new Map();
  for (const patient of patients) {
    const normalized = normalizeIndianMobile(patient.PhoneNumber);
    if (!normalized) {
      if (!String(patient.PhoneNumber).startsWith('ERASED')) invalid.push(patient);
      continue;
    }
    if (normalized !== patient.PhoneNumber) toNormalize.push({ ...patient, normalized });
    byMobile.set(normalized, [...(byMobile.get(normalized) || []), patient]);
  }
  const shared = [...byMobile.entries()].filter(([, list]) => list.length > 1);

  console.log(`\nDuplicate active bookings (extra copies): ${duplicates.length}`);
  for (const row of duplicates) console.log(`  ${row.AppointmentCode}  ${row.AppointmentDate} ${row.AppointmentTime}  copy #${row.copy}`);
  console.log(`\nPhone numbers to rewrite as +91XXXXXXXXXX: ${toNormalize.length}`);
  for (const row of toNormalize) console.log(`  ${row.PatientCode}  ${mask(row.PhoneNumber)} → ${mask(row.normalized)}`);
  console.log(`\nInvalid phone numbers (fix by hand; not changed): ${invalid.length}`);
  for (const row of invalid) console.log(`  ${row.PatientCode}  "${mask(row.PhoneNumber)}"  ${row.FullName}`);
  console.log(`\nMobiles shared by more than one patient record (review by hand; not changed): ${shared.length}`);
  for (const [mobile, list] of shared) console.log(`  ${mask(mobile)}: ${list.map((p) => `${p.PatientCode} (${p.FullName})`).join(', ')}`);

  if (!APPLY) {
    console.log('\nReport only. Run with --apply to cancel duplicate bookings and normalise phone numbers.');
  } else {
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
      for (const row of duplicates) {
        await new sql.Request(transaction)
          .input('id', sql.UniqueIdentifier, row.AppointmentId)
          .query("UPDATE dbo.Appointments SET AppointmentStatus = 'cancelled', UpdatedAt = SYSUTCDATETIME() WHERE AppointmentId = @id");
        await new sql.Request(transaction)
          .input('doctor', sql.UniqueIdentifier, row.DoctorId)
          .input('date', sql.VarChar(10), row.AppointmentDate)
          .input('time', sql.VarChar(5), row.AppointmentTime)
          .query(`UPDATE dbo.DoctorSchedules SET AvailableSlots = AvailableSlots + 1
                   WHERE DoctorId = @doctor AND ScheduleDate = @date AND CONVERT(varchar(5), StartTime, 108) = @time AND AvailableSlots < MaxSlots`);
      }
      for (const row of toNormalize) {
        await new sql.Request(transaction)
          .input('id', sql.UniqueIdentifier, row.PatientId)
          .input('phone', sql.NVarChar(30), row.normalized)
          .query('UPDATE dbo.Patients SET PhoneNumber = @phone, UpdatedAt = SYSUTCDATETIME() WHERE PatientId = @id');
      }
      await new sql.Request(transaction).query(
        `INSERT INTO AuditLogs (ActorType, ActorId, ActionName, EntityType, EntityId, Category, PayloadJson)
         VALUES ('system', 'data-cleanup-script', 'data.cleanup', 'database', '-', 'data_change', '${JSON.stringify({ duplicatesCancelled: duplicates.length, phonesNormalised: toNormalize.length })}')`,
      );
      await transaction.commit();
      console.log(`\nApplied: ${duplicates.length} duplicate booking(s) cancelled, ${toNormalize.length} phone number(s) normalised.`);
      console.log('Now run: node scripts/migrate.mjs ../database/mssql/012_booking_integrity.sql');
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await pool.close();
}
