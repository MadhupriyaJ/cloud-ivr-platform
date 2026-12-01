/* ─────────────────────────────────────────────────────────────
   012 — Booking integrity
   A patient cannot hold two active bookings for the same doctor, date and
   time, even if two requests arrive at once. Additive and idempotent.

   The unique index can only be created when no such duplicates exist. If
   older data has them, this script prints a message and skips the index;
   run `node scripts/data-cleanup.mjs` (report) and then
   `node scripts/data-cleanup.mjs --apply` to cancel the extra copies, and
   run this file again. The application-level lock prevents new duplicates
   either way.
   ───────────────────────────────────────────────────────────── */

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_Appointments_ActiveSlot' AND object_id = OBJECT_ID('dbo.Appointments'))
BEGIN
    IF EXISTS (
        SELECT 1
          FROM dbo.Appointments
         WHERE AppointmentStatus IN ('booked', 'rescheduled')
         GROUP BY PatientId, DoctorId, AppointmentDate, CONVERT(varchar(5), AppointmentTime, 108)
        HAVING COUNT(*) > 1
    )
        PRINT 'UX_Appointments_ActiveSlot not created: duplicate active bookings exist. Run scripts/data-cleanup.mjs, then this migration again.';
    ELSE
        EXEC('CREATE UNIQUE INDEX UX_Appointments_ActiveSlot ON dbo.Appointments (PatientId, DoctorId, AppointmentDate, AppointmentTime) WHERE AppointmentStatus IN (''booked'', ''rescheduled'')');
END;
GO
