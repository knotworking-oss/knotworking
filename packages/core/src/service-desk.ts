import { z } from "zod";
import { priorityKeys, type Priority } from "./enums";
import { addDays } from "./stock";
import {
  dateInZone,
  endOfDayInZone,
  startOfDayInZone,
  timeZoneOffsetMinutes,
  timeZoneSchema,
} from "./time-zone";

/**
 * Service desk
 * ------------
 * A ticket is a task with a `service_desk_tickets` row (see docs/service-desk.md). Due times are
 * never stored: they derive from the ticket's creation time, the task's current priority, the
 * queue's current targets and business hours, and the ticket's recorded pauses, so the server, the
 * web app and the sweep agree without recalculation.
 */

const id = z.uuid().toLowerCase();
export type PriorityKey = (typeof priorityKeys)[Priority];
export const serviceDeskPriorityKeys = ["urgent", "high", "medium", "low", "none"] as const;

/** Up to 365 days, in whole minutes. */
const minutes = z.number().int().min(1).max(525_600).nullable();
export const serviceDeskTargetSchema = z.strictObject({
  firstResponseMinutes: minutes,
  resolutionMinutes: minutes,
});
export type ServiceDeskTarget = z.infer<typeof serviceDeskTargetSchema>;
export const serviceDeskTargetsSchema = z.strictObject({
  urgent: serviceDeskTargetSchema,
  high: serviceDeskTargetSchema,
  medium: serviceDeskTargetSchema,
  low: serviceDeskTargetSchema,
  none: serviceDeskTargetSchema,
});
export type ServiceDeskTargets = z.infer<typeof serviceDeskTargetsSchema>;

/** A missing field inherits the queue's value. Null explicitly removes that target. */
const targetOverride = serviceDeskTargetSchema.partial();
export const serviceDeskTargetOverridesSchema = z.strictObject({
  urgent: targetOverride.optional(),
  high: targetOverride.optional(),
  medium: targetOverride.optional(),
  low: targetOverride.optional(),
  none: targetOverride.optional(),
});
export type ServiceDeskTargetOverrides = z.infer<typeof serviceDeskTargetOverridesSchema>;

export const serviceDeskCannedReplySchema = z.strictObject({
  queueId: id.nullable(),
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(10_000),
});
export type ServiceDeskCannedReplyInput = z.infer<typeof serviceDeskCannedReplySchema>;
export const SERVICE_DESK_STATUS_PLACEHOLDER = "{{status_link}}";

export const serviceDeskRatings = ["good", "okay", "bad"] as const;
export type ServiceDeskRating = (typeof serviceDeskRatings)[number];
export const serviceDeskSurveyResponseSchema = z.strictObject({
  rating: z.enum(serviceDeskRatings),
  comment: z.string().trim().max(2000).optional(),
});

export const SERVICE_DESK_MAX_FILES = 5;

/** A sensible starting point for a new queue (calendar time). */
export const defaultServiceDeskTargets: ServiceDeskTargets = {
  urgent: { firstResponseMinutes: 60, resolutionMinutes: 8 * 60 },
  high: { firstResponseMinutes: 4 * 60, resolutionMinutes: 24 * 60 },
  medium: { firstResponseMinutes: 8 * 60, resolutionMinutes: 3 * 24 * 60 },
  low: { firstResponseMinutes: 24 * 60, resolutionMinutes: 7 * 24 * 60 },
  none: { firstResponseMinutes: 24 * 60, resolutionMinutes: null },
};

// ─── Business hours ─────────────────────────────────────────────────────────

export const serviceDeskWeekdays = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type ServiceDeskWeekday = (typeof serviceDeskWeekdays)[number];

/** `HH:MM` to minutes after local midnight; `24:00` is the end of the day. */
export const serviceDeskTimeToMinutes = (time: string) =>
  Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const timeOfDay = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/, "Use HH:MM");
const openWindow = z
  .strictObject({ start: timeOfDay, end: timeOfDay })
  .refine((w) => serviceDeskTimeToMinutes(w.start) < serviceDeskTimeToMinutes(w.end), "End after the start");
const openDay = z
  .array(openWindow)
  .max(4)
  .refine(
    (windows) =>
      windows.every(
        (w, i) =>
          i === 0 || serviceDeskTimeToMinutes(windows[i - 1]!.end) <= serviceDeskTimeToMinutes(w.start),
      ),
    "List a day's hours in order, without overlaps",
  );

/** Per-queue business hours: the time zone, weekly open hours and closed dates targets count against. */
export const serviceDeskScheduleSchema = z
  .strictObject({
    timezone: timeZoneSchema,
    week: z.strictObject({
      mon: openDay,
      tue: openDay,
      wed: openDay,
      thu: openDay,
      fri: openDay,
      sat: openDay,
      sun: openDay,
    }),
    closedDates: z
      .array(z.iso.date())
      .max(366)
      .refine((dates) => new Set(dates).size === dates.length, "List each closed date once"),
  })
  .refine((s) => serviceDeskWeekdays.some((day) => s.week[day].length > 0), "Open on at least one day");
export type ServiceDeskSchedule = z.infer<typeof serviceDeskScheduleSchema>;

/** Monday to Friday, 09:00–17:00: a starting point for a queue that keeps office hours. */
export const defaultServiceDeskSchedule = (timezone: string): ServiceDeskSchedule => {
  const day = [{ start: "09:00", end: "17:00" }];
  return {
    timezone,
    week: { mon: day, tue: day, wed: day, thu: day, fri: day, sat: [], sun: [] },
    closedDates: [],
  };
};

/**
 * Where requesters' email replies go. Replies use its plus address with the ticket's 44-character
 * thread reference, so the local part has room for at most 19 characters and no `+` of its own.
 */
export const SERVICE_DESK_REFERENCE_LENGTH = 44;
export const serviceDeskEmailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());
export const serviceDeskReplyAddressSchema = serviceDeskEmailSchema.refine((address) => {
  const local = address.slice(0, address.lastIndexOf("@"));
  return !local.includes("+") && local.length + 1 + SERVICE_DESK_REFERENCE_LENGTH <= 64;
}, "Use an address whose part before @ has at most 19 characters and no +");

export const serviceDeskQueueSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  teamId: id,
  enabled: z.boolean(),
  targets: serviceDeskTargetsSchema,
  /** Business hours (null: calendar time). Omitted on an edit: unchanged. */
  schedule: serviceDeskScheduleSchema.nullable().optional(),
  /** The address the email relay routes to this queue's intake form (null: none). Omitted on an edit: unchanged. */
  replyAddress: serviceDeskReplyAddressSchema.nullable().optional(),
  satisfactionSurvey: z.boolean().optional(),
});
export type ServiceDeskQueueInput = z.infer<typeof serviceDeskQueueSchema>;
const requesterName = z.string().trim().max(200);

export const serviceDeskTicketOpenSchema = z.strictObject({
  taskId: id,
  requesterEmail: serviceDeskEmailSchema.nullable(),
  requesterName: requesterName.nullable(),
  customerId: id.nullable(),
});
export type ServiceDeskTicketOpenInput = z.infer<typeof serviceDeskTicketOpenSchema>;

export const serviceDeskTicketUpdateSchema = z
  .strictObject({
    requesterEmail: serviceDeskEmailSchema.nullable().optional(),
    requesterName: requesterName.nullable().optional(),
    customerId: id.nullable().optional(),
    /** Pauses (true) or resumes (false) the resolution clock while the requester owes an answer. */
    waitingOnRequester: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "Change at least one field");

export const serviceDeskMessageBodySchema = z.string().max(10_000);
export const serviceDeskReplySchema = z.strictObject({
  body: serviceDeskMessageBodySchema,
  /**
   * The requester email the author saw (null: none). When given, the reply is refused with 409
   * `requester_changed` if the ticket's requester has changed since, so it never reaches someone else.
   */
  expectedRequesterEmail: serviceDeskEmailSchema.nullable().optional(),
  /** Also mark the ticket as waiting on the requester, pausing its resolution clock until they answer. */
  waitOnRequester: z.boolean().optional(),
});
export const serviceDeskPublicReplySchema = z.strictObject({
  body: serviceDeskMessageBodySchema,
  website: z
    .string()
    .max(100)
    .refine((value) => value === "")
    .optional(),
});

export const serviceDeskTicketListSchema = z.object({
  queueId: id.optional(),
  status: z.enum(["open", "breached", "resolved"]).default("open"),
  before: id.optional(),
});

export type ServiceDeskTargetState = "none" | "met" | "on_track" | "at_risk" | "breached";

export interface ServiceDeskClock {
  /** When the target falls due, or null when the priority has no target. */
  dueAt: string | null;
  state: ServiceDeskTargetState;
}

/** A target is at risk once less than this share of its time remains. */
export const SERVICE_DESK_AT_RISK_SHARE = 0.25;
/** The requester's status link keeps working this long after the ticket is resolved. */
export const SERVICE_DESK_LINK_DAYS_AFTER_RESOLVED = 30;
/** Requester replies accepted per ticket in a rolling hour. */
export const SERVICE_DESK_INBOUND_PER_HOUR = 20;

const MINUTE = 60_000;
/** Due times further out than this (a tiny schedule against a long target) are capped here. */
const HORIZON_MS = 3660 * 86_400_000;
type Span = readonly [number, number];
export interface ServiceDeskPause {
  startedAt: Date;
  /** Null while the ticket is still waiting on the requester. */
  endedAt: Date | null;
}

/** The instant a local wall-clock time (minutes after midnight) falls on a local date. */
function localInstant(date: string, minutes: number, zone: string) {
  if (minutes >= 1440) return endOfDayInZone(date, zone).getTime();
  const [y, m, d] = date.split("-").map(Number);
  const local = Date.UTC(y!, m! - 1, d!) + minutes * MINUTE;
  const guess = local - timeZoneOffsetMinutes(local, zone) * MINUTE;
  return local - timeZoneOffsetMinutes(guess, zone) * MINUTE;
}

/** Open time from `from` until `until`, in order: the schedule's windows, or all of it without one. */
function* openSpans(schedule: ServiceDeskSchedule | null | undefined, from: number, until: number) {
  if (from >= until) return;
  if (!schedule) {
    yield [from, until] as Span;
    return;
  }
  const zone = schedule.timezone;
  const closed = new Set(schedule.closedDates);
  for (let date = dateInZone(from, zone); startOfDayInZone(date, zone).getTime() < until;) {
    if (!closed.has(date)) {
      const weekday = serviceDeskWeekdays[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]!;
      for (const window of schedule.week[weekday]) {
        const start = Math.max(from, localInstant(date, serviceDeskTimeToMinutes(window.start), zone));
        const end = Math.min(until, localInstant(date, serviceDeskTimeToMinutes(window.end), zone));
        if (end > start) yield [start, end] as Span;
      }
    }
    date = addDays(date, 1);
  }
}

/** `spans` without the (sorted, merged) pauses. */
function* withoutPauses(spans: Iterable<Span>, pauses: readonly Span[]) {
  for (const [start, end] of spans) {
    let cursor = start;
    for (const [pauseStart, pauseEnd] of pauses) {
      if (pauseEnd <= cursor || pauseStart >= end) continue;
      if (pauseStart > cursor) yield [cursor, pauseStart] as Span;
      cursor = Math.max(cursor, pauseEnd);
      if (cursor >= end) break;
    }
    if (cursor < end) yield [cursor, end] as Span;
  }
}

/** The instant `ms` of working time after `from` has passed (capped ten years out). */
function addWorkingTime(
  from: number,
  ms: number,
  schedule: ServiceDeskSchedule | null | undefined,
  pauses: readonly Span[],
) {
  let left = ms;
  for (const [start, end] of withoutPauses(openSpans(schedule, from, from + HORIZON_MS), pauses)) {
    if (end - start >= left) return start + left;
    left -= end - start;
  }
  return from + HORIZON_MS;
}

/** Working time between two instants under a schedule (pauses aside). */
export function serviceDeskWorkingMs(schedule: ServiceDeskSchedule | null | undefined, from: Date, to: Date) {
  let total = 0;
  for (const [start, end] of openSpans(schedule, from.getTime(), to.getTime())) total += end - start;
  return total;
}

/** Pauses as sorted, merged spans, an open one running until `until` (resolution, or now). */
function pauseSpans(pauses: readonly ServiceDeskPause[], until: number): Span[] {
  const spans = pauses
    .map((p) => [p.startedAt.getTime(), Math.min(p.endedAt?.getTime() ?? until, until)] as Span)
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [start, end] of spans) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function clock(
  createdAt: Date,
  targetMinutes: number | null,
  doneAt: Date | null,
  now: Date,
  schedule: ServiceDeskSchedule | null | undefined,
  pauses: readonly Span[],
): ServiceDeskClock {
  if (targetMinutes === null) return { dueAt: null, state: doneAt ? "met" : "none" };
  const target = targetMinutes * MINUTE;
  const due = new Date(addWorkingTime(createdAt.getTime(), target, schedule, pauses));
  const dueAt = due.toISOString();
  if (doneAt) return { dueAt, state: doneAt.getTime() <= due.getTime() ? "met" : "breached" };
  if (now.getTime() > due.getTime()) return { dueAt, state: "breached" };
  // Pauses end by now, so the time left is the schedule's open time until the due time.
  const left = serviceDeskWorkingMs(schedule, now, due);
  return { dueAt, state: left <= target * SERVICE_DESK_AT_RISK_SHARE ? "at_risk" : "on_track" };
}

/**
 * First-response and resolution clocks for one ticket. Targets count the queue's business hours
 * (calendar time without a schedule), and the resolution clock skips time spent waiting on the
 * requester. With neither, a due time is `created + target`: the server's SQL prefilter in
 * `apps/server/src/services/service-desk.ts` (`dueAtSql`) is that lower bound.
 */
export function serviceDeskClocks(input: {
  targets: ServiceDeskTargets;
  priority: Priority;
  createdAt: Date;
  firstRespondedAt: Date | null;
  resolvedAt: Date | null;
  now?: Date;
  schedule?: ServiceDeskSchedule | null;
  pauses?: readonly ServiceDeskPause[];
}) {
  const now = input.now ?? new Date();
  const target = input.targets[priorityKeys[input.priority]];
  const firstResponse = clock(
    input.createdAt,
    target.firstResponseMinutes,
    input.firstRespondedAt,
    now,
    input.schedule,
    [],
  );
  const pauses = pauseSpans(input.pauses ?? [], (input.resolvedAt ?? now).getTime());
  return {
    // Resolved (or declined) without a public reply: no response was owed, unless it was already late.
    firstResponse:
      !input.firstRespondedAt && input.resolvedAt
        ? {
            dueAt: firstResponse.dueAt,
            state:
              firstResponse.dueAt && input.resolvedAt.getTime() > Date.parse(firstResponse.dueAt)
                ? ("breached" as const)
                : ("none" as const),
          }
        : firstResponse,
    resolution: clock(
      input.createdAt,
      target.resolutionMinutes,
      input.resolvedAt,
      now,
      input.schedule,
      pauses,
    ),
  };
}

/** What the requester's status page calls the ticket's progress. */
export type ServiceDeskPublicStatus = "received" | "in_progress" | "resolved" | "closed";
export function serviceDeskPublicStatus(stateType: string): ServiceDeskPublicStatus {
  if (stateType === "completed") return "resolved";
  if (stateType === "canceled") return "closed";
  if (stateType === "started") return "in_progress";
  return "received";
}

/** The status page's status, "waiting" while an open ticket waits on the requester's answer. */
export type ServiceDeskPublicTicketStatus = ServiceDeskPublicStatus | "waiting";
export function serviceDeskPublicTicketStatus(
  stateType: string,
  waitingOnRequester: boolean,
): ServiceDeskPublicTicketStatus {
  const status = serviceDeskPublicStatus(stateType);
  return waitingOnRequester && status !== "resolved" && status !== "closed" ? "waiting" : status;
}

// ─── Email replies ──────────────────────────────────────────────────────────

/** Reply emails start their footer with this line; a requester's reply is cut where it reappears. */
export const SERVICE_DESK_REPLY_MARKER = "##- Please type your reply above this line -##";

/**
 * A requester's emailed reply without the quoted conversation: cut at our marker, an "On … wrote:"
 * line, an "Original Message" separator, an Outlook `From:`/`Sent:` header block or a `-- `
 * signature, then trailing `>` quotes and blank lines. Falls back to the whole text when that
 * leaves nothing.
 */
export function stripQuotedReply(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const next = (i: number) => (lines[i + 1] ?? "").trim();
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const line = raw.trim();
    if (
      line.includes(SERVICE_DESK_REPLY_MARKER) ||
      /^-{2,}\s*original message\s*-{2,}$/i.test(line) ||
      /^on\b.{0,300}\bwrote:$/i.test(line) ||
      (/^on\b/i.test(line) && line.length <= 300 && /\bwrote:$/i.test(next(i))) ||
      (/^_{10,}$/.test(line) && /^from:\s/i.test(next(i))) ||
      (/^from:\s/i.test(line) &&
        lines.slice(i + 1, i + 5).some((l) => /^(sent|date):\s/i.test(l.trim())) &&
        lines.slice(i + 1, i + 6).some((l) => /^subject:\s?/i.test(l.trim()))) ||
      raw === "-- "
    ) {
      end = i;
      break;
    }
  }
  const kept = lines.slice(0, end);
  while (kept.length && (kept.at(-1)!.trim() === "" || kept.at(-1)!.trimStart().startsWith(">"))) kept.pop();
  return kept.join("\n").trim() || text.trim();
}
