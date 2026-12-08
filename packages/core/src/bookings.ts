import { z } from "zod";
import { timeZoneOffsetMinutes } from "./time-zone";

/**
 * Bookings module (`bookings`): book shared rooms, equipment and vehicles. A bookable resource
 * stands alone or points at an asset of the register (`assets`, a soft dependency). Bookings of a
 * resource never overlap: the database refuses a pending or confirmed booking that overlaps
 * another, and the API also keeps the resource's buffer between them. See docs/bookings.md.
 *
 * Times are instants (ISO 8601 with an offset); days and weeks are decided in the workspace's
 * time zone. No DOM or Node APIs.
 */

export const bookingResourceKinds = ["room", "equipment", "vehicle", "other"] as const;
export type BookingResourceKind = (typeof bookingResourceKinds)[number];
export const bookingResourceKindLabels: Record<BookingResourceKind, string> = {
  room: "Room",
  equipment: "Equipment",
  vehicle: "Vehicle",
  other: "Other",
};

export const bookingResourceStatuses = ["active", "archived"] as const;
export type BookingResourceStatus = (typeof bookingResourceStatuses)[number];

/**
 * `pending` waits for a manager (an approval resource); `confirmed` is booked. Both hold the slot.
 * `rejected` and `cancelled` free it and are final.
 */
export const bookingStatuses = ["pending", "confirmed", "rejected", "cancelled"] as const;
export type BookingStatus = (typeof bookingStatuses)[number];
export const bookingStatusLabels: Record<BookingStatus, string> = {
  pending: "Awaiting approval",
  confirmed: "Confirmed",
  rejected: "Rejected",
  cancelled: "Cancelled",
};
/** Statuses that hold a resource's time. */
export const bookingHoldingStatuses = ["pending", "confirmed"] as const satisfies readonly BookingStatus[];
export const bookingHoldsSlot = (status: BookingStatus) => status === "pending" || status === "confirmed";

/** Longest booking anyone can make, whatever the resource's rules: 31 days. */
export const BOOKING_MAX_MINUTES = 31 * 24 * 60;
/** How long a timeline or free-slot range may be: 31 days. */
export const BOOKING_MAX_RANGE_DAYS = 31;
/** Grace for "not in the past": a booking may start up to this many minutes ago. */
export const BOOKING_PAST_GRACE_MINUTES = 5;

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => v || null)
    .nullable();
const requiredText = (max: number) => z.string().trim().min(1).max(max);
const minutes = (max: number) => z.number().int().min(1).max(max).nullable();
/** An instant with an explicit offset or `Z`, so a booking never depends on the caller's zone. */
export const bookingInstantSchema = z.iso.datetime({ offset: true });

const resourceFields = {
  name: requiredText(200),
  kind: z.enum(bookingResourceKinds),
  /** The asset of the register this is (needs the assets module); one resource per asset. */
  assetId: z.uuid().nullable(),
  /** How many people it seats or carries. */
  capacity: z.number().int().min(1).max(100_000).nullable(),
  location: optionalText(200),
  description: optionalText(4000),
  /** Bookings by people without manage wait for a manager's approval. */
  requiresApproval: z.boolean(),
  /** Shortest booking, in minutes. */
  minDurationMinutes: minutes(BOOKING_MAX_MINUTES),
  /** Longest booking, in minutes. */
  maxDurationMinutes: minutes(BOOKING_MAX_MINUTES),
  /** How far ahead a booking may start, in days. */
  maxAdvanceDays: z.number().int().min(1).max(3650).nullable(),
  /** Minutes kept free before and after each booking (cleaning, handover). */
  bufferMinutes: z
    .number()
    .int()
    .min(0)
    .max(24 * 60),
};

const durationsInOrder = (v: { minDurationMinutes?: number | null; maxDurationMinutes?: number | null }) =>
  v.minDurationMinutes == null ||
  v.maxDurationMinutes == null ||
  v.minDurationMinutes <= v.maxDurationMinutes;
const DURATIONS_MESSAGE = "The shortest booking can't be longer than the longest";

export const bookingResourceCreateSchema = z
  .object({
    id: z.uuid().optional(),
    name: resourceFields.name,
    kind: resourceFields.kind,
    assetId: resourceFields.assetId.optional(),
    capacity: resourceFields.capacity.optional(),
    location: resourceFields.location.optional(),
    description: resourceFields.description.optional(),
    requiresApproval: resourceFields.requiresApproval.default(false),
    minDurationMinutes: resourceFields.minDurationMinutes.optional(),
    maxDurationMinutes: resourceFields.maxDurationMinutes.optional(),
    maxAdvanceDays: resourceFields.maxAdvanceDays.optional(),
    bufferMinutes: resourceFields.bufferMinutes.default(0),
  })
  .refine(durationsInOrder, { message: DURATIONS_MESSAGE, path: ["minDurationMinutes"] });
export type BookingResourceCreateInput = z.infer<typeof bookingResourceCreateSchema>;

/** A change to a resource. Archiving and restoring are separate actions. */
export const bookingResourceUpdateSchema = z
  .object({ ...resourceFields, expectedRevision: z.number().int().min(1) })
  .partial()
  .refine(
    ({ expectedRevision: _r, ...patch }) => Object.values(patch).some((v) => v !== undefined),
    "Nothing to update",
  )
  .refine(durationsInOrder, { message: DURATIONS_MESSAGE, path: ["minDurationMinutes"] });
export type BookingResourceUpdateInput = z.infer<typeof bookingResourceUpdateSchema>;

export const bookingResourceListQuerySchema = z.object({
  /** Matches name, location or description. */
  q: z.string().trim().max(200).optional(),
  kind: z.enum(bookingResourceKinds).optional(),
  status: z.enum([...bookingResourceStatuses, "all"]).default("active"),
  limit: z.coerce.number().int().min(1).max(500).default(200),
  offset: z.coerce.number().int().min(0).default(0),
});
export type BookingResourceListQuery = z.infer<typeof bookingResourceListQuerySchema>;

const bookingFields = {
  resourceId: z.uuid(),
  title: requiredText(200),
  startsAt: bookingInstantSchema,
  endsAt: bookingInstantSchema,
  /** Members taking part (not the booker). */
  attendeeIds: z.array(z.uuid()).max(100),
  notes: optionalText(4000),
  /** A workspace meeting this booking is for (needs the calendar module). */
  meetingId: z.uuid().nullable(),
};

const endsAfterStart = (v: { startsAt?: string; endsAt?: string }) =>
  !v.startsAt || !v.endsAt || Date.parse(v.endsAt) > Date.parse(v.startsAt);
const ENDS_MESSAGE = "A booking must end after it starts";

export const bookingCreateSchema = z
  .object({
    id: z.uuid().optional(),
    resourceId: bookingFields.resourceId,
    title: bookingFields.title,
    startsAt: bookingFields.startsAt,
    endsAt: bookingFields.endsAt,
    attendeeIds: bookingFields.attendeeIds.default([]),
    notes: bookingFields.notes.optional(),
    meetingId: bookingFields.meetingId.optional(),
    /** Who it is for; another member needs manage. Defaults to the caller. */
    bookedById: z.uuid().optional(),
  })
  .refine(endsAfterStart, { message: ENDS_MESSAGE, path: ["endsAt"] });
export type BookingCreateInput = z.infer<typeof bookingCreateSchema>;

/**
 * A change to a pending or confirmed booking. Moving it (time or resource) is checked like a new
 * booking. `expectedRevision` refuses the change when someone else changed it since it was read.
 */
export const bookingUpdateSchema = z
  .object({ ...bookingFields, expectedRevision: z.number().int().min(1) })
  .partial()
  .refine(
    ({ expectedRevision: _r, ...patch }) => Object.values(patch).some((v) => v !== undefined),
    "Nothing to update",
  )
  .refine(endsAfterStart, { message: ENDS_MESSAGE, path: ["endsAt"] });
export type BookingUpdateInput = z.infer<typeof bookingUpdateSchema>;

export const bookingCancelSchema = z.object({ reason: optionalText(1000).optional() });
export type BookingCancelInput = z.infer<typeof bookingCancelSchema>;

export const bookingDecisionSchema = z.object({ note: optionalText(1000).optional() });
export type BookingDecisionInput = z.infer<typeof bookingDecisionSchema>;

const flag = z
  .enum(["true", "false"])
  .optional()
  .transform((v) => (v === undefined ? undefined : v === "true"));

export const bookingListQuerySchema = z
  .object({
    resourceId: z.uuid().optional(),
    kind: z.enum(bookingResourceKinds).optional(),
    /** Bookings that end after this instant. */
    from: bookingInstantSchema.optional(),
    /** Bookings that start before this instant. */
    to: bookingInstantSchema.optional(),
    /** Only the caller's bookings (booked by or for them). */
    mine: flag,
    /** Bookings waiting for approval that the caller may decide (managers). */
    awaitingDecision: flag,
    status: z.enum([...bookingStatuses, "active"]).optional(),
    /** Matches title or notes. */
    q: z.string().trim().max(200).optional(),
    /** `asc` (default) for what's coming, `desc` for history. */
    order: z.enum(["asc", "desc"]).default("asc"),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .refine((v) => !v.from || !v.to || Date.parse(v.to) > Date.parse(v.from), {
    message: "`to` must be after `from`",
    path: ["to"],
  });
export type BookingListQuery = z.infer<typeof bookingListQuerySchema>;

const rangeWithin = (v: { from: string; to: string }) =>
  Date.parse(v.to) > Date.parse(v.from) &&
  Date.parse(v.to) - Date.parse(v.from) <= BOOKING_MAX_RANGE_DAYS * 86_400_000;
const RANGE_MESSAGE = `\`to\` must be after \`from\` and at most ${BOOKING_MAX_RANGE_DAYS} days later`;

/** The timeline: active resources (of a kind, or one) and their bookings in a range. */
export const bookingTimelineQuerySchema = z
  .object({
    from: bookingInstantSchema,
    to: bookingInstantSchema,
    kind: z.enum(bookingResourceKinds).optional(),
    resourceId: z.uuid().optional(),
  })
  .refine(rangeWithin, { message: RANGE_MESSAGE, path: ["to"] });
export type BookingTimelineQuery = z.infer<typeof bookingTimelineQuerySchema>;

/** Free time of at least `durationMinutes`, for one resource or every active resource of a kind. */
export const bookingFreeSlotsQuerySchema = z
  .object({
    from: bookingInstantSchema,
    to: bookingInstantSchema,
    durationMinutes: z.coerce.number().int().min(5).max(BOOKING_MAX_MINUTES),
    resourceId: z.uuid().optional(),
    kind: z.enum(bookingResourceKinds).optional(),
    /** Seats or places needed. */
    minCapacity: z.coerce.number().int().min(1).max(100_000).optional(),
    /** Slots returned per resource. */
    limit: z.coerce.number().int().min(1).max(50).default(10),
  })
  .refine(rangeWithin, { message: RANGE_MESSAGE, path: ["to"] });
export type BookingFreeSlotsQuery = z.infer<typeof bookingFreeSlotsQuerySchema>;

// ─── Rules ───────────────────────────────────────────────────────────────────

export interface BookingRules {
  minDurationMinutes: number | null;
  maxDurationMinutes: number | null;
  maxAdvanceDays: number | null;
}

export type BookingRuleProblem =
  | { code: "too_short"; message: string }
  | { code: "too_long"; message: string }
  | { code: "too_far_ahead"; message: string }
  | { code: "in_the_past"; message: string };

/** Words for a number of minutes: "45 minutes", "2 hours", "1 hour 30 minutes", "3 days". */
export function formatBookingMinutes(total: number): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (total % 1440 === 0) return plural(total / 1440, "day");
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  if (hours === 0) return plural(mins, "minute");
  return mins ? `${plural(hours, "hour")} ${plural(mins, "minute")}` : plural(hours, "hour");
}

/**
 * Why a booking breaks a resource's rules, or null. `exempt` (managers) skips the duration, window
 * and past checks; nobody can make a booking longer than {@link BOOKING_MAX_MINUTES}.
 */
export function bookingRuleProblem(
  rules: BookingRules,
  booking: { startsAt: Date; endsAt: Date },
  now: Date,
  exempt = false,
): BookingRuleProblem | null {
  const length = Math.round((booking.endsAt.getTime() - booking.startsAt.getTime()) / 60_000);
  if (length > BOOKING_MAX_MINUTES)
    return {
      code: "too_long",
      message: `A booking can't be longer than ${formatBookingMinutes(BOOKING_MAX_MINUTES)}`,
    };
  if (exempt) return null;
  if (booking.startsAt.getTime() < now.getTime() - BOOKING_PAST_GRACE_MINUTES * 60_000)
    return { code: "in_the_past", message: "A booking can't start in the past" };
  if (rules.minDurationMinutes != null && length < rules.minDurationMinutes)
    return {
      code: "too_short",
      message: `Bookings of this resource last at least ${formatBookingMinutes(rules.minDurationMinutes)}`,
    };
  if (rules.maxDurationMinutes != null && length > rules.maxDurationMinutes)
    return {
      code: "too_long",
      message: `Bookings of this resource last at most ${formatBookingMinutes(rules.maxDurationMinutes)}`,
    };
  if (
    rules.maxAdvanceDays != null &&
    booking.startsAt.getTime() > now.getTime() + rules.maxAdvanceDays * 86_400_000
  )
    return {
      code: "too_far_ahead",
      message: `This resource can be booked at most ${rules.maxAdvanceDays} day${rules.maxAdvanceDays === 1 ? "" : "s"} ahead`,
    };
  return null;
}

/** Whether `[aStart, aEnd)` and `[bStart, bEnd)` come within `bufferMinutes` of each other. */
export function bookingsClash(
  a: { startsAt: Date; endsAt: Date },
  b: { startsAt: Date; endsAt: Date },
  bufferMinutes = 0,
): boolean {
  const buffer = bufferMinutes * 60_000;
  return (
    a.startsAt.getTime() < b.endsAt.getTime() + buffer && b.startsAt.getTime() < a.endsAt.getTime() + buffer
  );
}

/**
 * Free stretches of `[from, to)` at least `durationMinutes` long, given the busy bookings and a
 * buffer kept free either side of each. Slots start on the hour, half hour or quarter hour where
 * they can (`alignMinutes`); each slot is the whole free stretch, so a caller can book any part.
 */
export function freeBookingSlots(
  busy: readonly { startsAt: Date; endsAt: Date }[],
  range: { from: Date; to: Date },
  durationMinutes: number,
  bufferMinutes = 0,
  alignMinutes = 15,
): { startsAt: Date; endsAt: Date }[] {
  const buffer = bufferMinutes * 60_000;
  const need = durationMinutes * 60_000;
  const align = alignMinutes * 60_000;
  const blocks = busy
    .map((b) => ({ start: b.startsAt.getTime() - buffer, end: b.endsAt.getTime() + buffer }))
    .sort((a, b) => a.start - b.start);
  const slots: { startsAt: Date; endsAt: Date }[] = [];
  let cursor = range.from.getTime();
  const end = range.to.getTime();
  const emit = (from: number, until: number) => {
    const start = align > 0 ? Math.ceil(from / align) * align : from;
    if (until - start >= need) slots.push({ startsAt: new Date(start), endsAt: new Date(until) });
  };
  for (const block of blocks) {
    if (block.end <= cursor) continue;
    if (block.start >= end) break;
    if (block.start > cursor) emit(cursor, Math.min(block.start, end));
    cursor = Math.max(cursor, block.end);
    if (cursor >= end) break;
  }
  if (cursor < end) emit(cursor, end);
  return slots;
}

/**
 * The instant a wall-clock time on a calendar date has in a zone (`"2026-03-29"`, `"09:30"`,
 * `"Europe/London"`). A time skipped by a spring-forward transition moves forward by the gap; a
 * repeated time takes the earlier instant.
 */
export function zonedInstant(date: string, time: string, zone: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const wall = Date.UTC(y!, m! - 1, d!, hh!, mm!);
  // The offsets half a day either side cover any transition near the time.
  const candidates = [-12, 12].map((h) => wall - timeZoneOffsetMinutes(wall + h * 3_600_000, zone) * 60_000);
  const exact = candidates.filter((t) => t + timeZoneOffsetMinutes(t, zone) * 60_000 === wall);
  // Repeated time: both are right, take the earlier. Skipped time: neither, take the later.
  return new Date(exact.length ? Math.min(...exact) : Math.max(...candidates));
}

/** The wall-clock `HH:MM` of an instant in a zone. */
export function timeInZone(at: Date | string, zone: string): string {
  const ms = typeof at === "string" ? Date.parse(at) : at.getTime();
  const local = new Date(ms + timeZoneOffsetMinutes(ms, zone) * 60_000);
  return `${String(local.getUTCHours()).padStart(2, "0")}:${String(local.getUTCMinutes()).padStart(2, "0")}`;
}
