/**
 * The instant `months` calendar months before `now` (UTC), clamped to the end of a shorter month:
 * 31 March less one month is 28 (or 29) February, never 3 March. Retention cutoffs use it, so a
 * record is never removed before its full period has passed.
 */
export function monthsBefore(now: Date, months: number) {
  const d = new Date(now.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}
