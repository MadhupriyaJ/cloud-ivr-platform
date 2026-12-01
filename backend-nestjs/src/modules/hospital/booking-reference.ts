/** Short, speakable booking reference: last 6 characters of the appointment code. */
export function referenceOf(appointmentCode: string): string {
  return String(appointmentCode || '').replace(/[^a-z0-9]/gi, '').slice(-6).toUpperCase();
}
