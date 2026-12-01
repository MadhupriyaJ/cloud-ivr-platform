/**
 * When is a new booking (or a move) a duplicate of one the patient already holds?
 *
 *   same doctor, different date              -> allowed (follow-up / review visit)
 *   same doctor, same date (any time)        -> duplicate: one visit per doctor per day
 *   different doctor, same date and time     -> clash: the patient cannot be in two places
 *   different doctor, same date, other time  -> allowed
 *
 * `rows` are the patient's active (booked / rescheduled) appointments; cancelled
 * ones must already be filtered out. "Same patient" is decided by the caller
 * (same mobile number), not here.
 */
export interface BookingSlot {
  doctorId: string;
  /** YYYY-MM-DD */
  date: string;
  /** HH:MM (longer values are cut to HH:MM) */
  time: string;
}

export function findBookingConflict<T>(
  rows: T[],
  wanted: BookingSlot,
  slotOf: (row: T) => BookingSlot,
): { row: T; sameDoctor: boolean } | null {
  const sameId = (a: string, b: string) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
  const sameDay = rows.find((row) => {
    const slot = slotOf(row);
    return slot.date === wanted.date && sameId(slot.doctorId, wanted.doctorId);
  });
  if (sameDay) return { row: sameDay, sameDoctor: true };

  const sameTime = rows.find((row) => {
    const slot = slotOf(row);
    return slot.date === wanted.date && String(slot.time).slice(0, 5) === String(wanted.time).slice(0, 5);
  });
  return sameTime ? { row: sameTime, sameDoctor: false } : null;
}
