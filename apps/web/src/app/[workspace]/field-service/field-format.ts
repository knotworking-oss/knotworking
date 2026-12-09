import { fieldWallClock } from "@knotworking/core";
import { formatLongDate } from "@/lib/format";

/** "08/12/2026 09:00–11:00" in the workspace's time zone (the end's date too when it differs). */
export function formatWindow(start: string | Date | null, end: string | Date | null, zone: string) {
  if (!start || !end) return "Not scheduled";
  const from = fieldWallClock(start, zone);
  const to = fieldWallClock(end, zone);
  return from.date === to.date
    ? `${formatLongDate(from.date)} ${from.time}–${to.time}`
    : `${formatLongDate(from.date)} ${from.time} – ${formatLongDate(to.date)} ${to.time}`;
}

/** "09:00" on the workspace's wall clock. */
export const clockTime = (at: string | Date | null, zone: string) =>
  at ? fieldWallClock(at, zone).time : "";

/** A maps search for an address (opens the phone's maps app). */
export const mapsLink = (address: string) =>
  `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address.replace(/\s+/g, " "))}`;

/** A tel: link with only the characters a dialler takes. */
export const telLink = (phone: string) => `tel:${phone.replace(/[^\d+]/g, "")}`;
