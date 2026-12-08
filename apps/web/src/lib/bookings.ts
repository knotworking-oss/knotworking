import { dateInZone, formatBookingMinutes, timeInZone } from "@knotworking/core";

/** Words for bookings, shared by server pages and client components. */

/** The rules of a resource in words, e.g. "30 minutes to 4 hours · up to 14 days ahead · 15 minutes between". */
export function resourceRules(resource: {
  minDurationMinutes: number | null;
  maxDurationMinutes: number | null;
  maxAdvanceDays: number | null;
  bufferMinutes: number;
  requiresApproval: boolean;
}): string[] {
  const rules: string[] = [];
  const { minDurationMinutes: min, maxDurationMinutes: max } = resource;
  if (min != null && max != null) rules.push(`${formatBookingMinutes(min)} to ${formatBookingMinutes(max)}`);
  else if (min != null) rules.push(`at least ${formatBookingMinutes(min)}`);
  else if (max != null) rules.push(`at most ${formatBookingMinutes(max)}`);
  if (resource.maxAdvanceDays != null)
    rules.push(`up to ${resource.maxAdvanceDays} day${resource.maxAdvanceDays === 1 ? "" : "s"} ahead`);
  if (resource.bufferMinutes) rules.push(`${formatBookingMinutes(resource.bufferMinutes)} between bookings`);
  if (resource.requiresApproval) rules.push("needs approval");
  return rules;
}

/** "Tue 8 Dec, 09:00–10:30" in the workspace's zone (or with both dates when it spans days). */
export function formatBookingTime(startsAt: string, endsAt: string, timeZone: string) {
  const day = (iso: string) =>
    new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone }).format(
      new Date(iso),
    );
  const sameDay = dateInZone(startsAt, timeZone) === dateInZone(new Date(Date.parse(endsAt) - 1), timeZone);
  return sameDay
    ? `${day(startsAt)}, ${timeInZone(startsAt, timeZone)}–${timeInZone(endsAt, timeZone)}`
    : `${day(startsAt)} ${timeInZone(startsAt, timeZone)} – ${day(endsAt)} ${timeInZone(endsAt, timeZone)}`;
}
