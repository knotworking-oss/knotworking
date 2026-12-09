import { z } from "zod";
import { checklistCheckCreateSchema } from "./site";
import { addDaysToIsoDate, addMonthsToIsoDate } from "./sops";
import { dateInZone, timeZoneOffsetMinutes } from "./time-zone";

/**
 * Field service (`field_service`): jobs at customer sites, scheduled to technicians, worked on site
 * and signed off by the customer. A signed-off job is immutable. Recurring schedules generate jobs.
 * See docs/field-service.md.
 */

export const fieldJobStatuses = [
  "unscheduled",
  "scheduled",
  "en_route",
  "on_site",
  "completed",
  "signed_off",
  "cancelled",
] as const;
export type FieldJobStatus = (typeof fieldJobStatuses)[number];
export const fieldJobStatusLabels = {
  unscheduled: "Unscheduled",
  scheduled: "Scheduled",
  en_route: "En route",
  on_site: "On site",
  completed: "Completed",
  signed_off: "Signed off",
  cancelled: "Cancelled",
} satisfies Record<FieldJobStatus, string>;

/** Jobs still to be worked: they hold their technicians' time and count for double booking. */
export const fieldJobLiveStatuses = [
  "scheduled",
  "en_route",
  "on_site",
] as const satisfies readonly FieldJobStatus[];
/** Jobs that can still be changed. */
export const fieldJobOpenStatuses = [
  "unscheduled",
  "scheduled",
  "en_route",
  "on_site",
  "completed",
] as const satisfies readonly FieldJobStatus[];
/** Jobs that can be cancelled: anything before the work is completed. */
export const fieldJobCancellableStatuses = [
  "unscheduled",
  "scheduled",
  "en_route",
  "on_site",
] as const satisfies readonly FieldJobStatus[];

export const isFieldJobOpen = (status: FieldJobStatus) =>
  (fieldJobOpenStatuses as readonly string[]).includes(status);

/**
 * The moves a job can make. Scheduling and unscheduling go through the schedule endpoint; the rest
 * through their own actions (en route, arrive, depart, reopen, sign off, cancel).
 */
export const fieldJobTransitions: Record<FieldJobStatus, readonly FieldJobStatus[]> = {
  unscheduled: ["scheduled", "cancelled"],
  scheduled: ["unscheduled", "en_route", "on_site", "cancelled"],
  en_route: ["on_site", "cancelled"],
  on_site: ["completed", "cancelled"],
  completed: ["on_site", "signed_off"],
  signed_off: [],
  cancelled: [],
};

export const canMoveFieldJob = (from: FieldJobStatus, to: FieldJobStatus) =>
  fieldJobTransitions[from].includes(to);

export const fieldJobPriorities = ["low", "normal", "high", "urgent"] as const;
export type FieldJobPriority = (typeof fieldJobPriorities)[number];
export const fieldJobPriorityLabels = {
  low: "Low",
  normal: "Normal",
  high: "High",
  urgent: "Urgent",
} satisfies Record<FieldJobPriority, string>;

export const fieldScheduleUnits = ["day", "week", "month"] as const;
export type FieldScheduleUnit = (typeof fieldScheduleUnits)[number];
export const fieldScheduleStatuses = ["active", "paused", "ended"] as const;
export type FieldScheduleStatus = (typeof fieldScheduleStatuses)[number];

/** Most jobs one recurring schedule makes in one run (the rest come on the next run). */
export const FIELD_SCHEDULE_BATCH = 20;
/** Longest scheduled window: a job is a visit, not a project. */
export const FIELD_JOB_MAX_WINDOW_HOURS = 24 * 7;
/** Largest signature image, in characters of its data URL (about 200 kB of PNG). */
export const FIELD_SIGNATURE_MAX_LENGTH = 270_000;
export const FIELD_JOB_MAX_TECHNICIANS = 20;
export const FIELD_JOB_MAX_ASSETS = 50;

/** The occurrence after `date` for a schedule repeating every `every` `unit`s. */
export function nextFieldOccurrence(date: string, every: number, unit: FieldScheduleUnit): string {
  if (unit === "month") return addMonthsToIsoDate(date, every);
  return addDaysToIsoDate(date, unit === "week" ? every * 7 : every);
}

/**
 * The occurrences of a schedule due for generation on `today`: from `nextDueOn`, every
 * occurrence on or before `today + leadDays` (and not after `endsOn`), at most `limit`.
 */
export function dueFieldOccurrences(
  s: { nextDueOn: string; every: number; unit: FieldScheduleUnit; endsOn: string | null; leadDays: number },
  today: string,
  limit = FIELD_SCHEDULE_BATCH,
): { occurrences: string[]; next: string } {
  const horizon = addDaysToIsoDate(today, s.leadDays);
  const occurrences: string[] = [];
  let at = s.nextDueOn;
  while (at <= horizon && (!s.endsOn || at <= s.endsOn) && occurrences.length < limit) {
    occurrences.push(at);
    at = nextFieldOccurrence(at, s.every, s.unit);
  }
  return { occurrences, next: at };
}

/** The instant a wall-clock `HH:MM` on `date` is in `zone` (for window pickers). */
export function fieldInstant(date: string, time: string, zone: string): Date {
  const wall = Date.parse(`${date}T${time.length === 5 ? `${time}:00` : time}Z`);
  let offset = timeZoneOffsetMinutes(wall, zone);
  let at = wall - offset * 60_000;
  // Near a clock change the offset at the result can differ from the one at the guess.
  const second = timeZoneOffsetMinutes(at, zone);
  if (second !== offset) {
    offset = second;
    at = wall - offset * 60_000;
  }
  return new Date(at);
}

/** An instant as the date and `HH:MM` on the wall clock of `zone`. */
export function fieldWallClock(at: Date | string, zone: string): { date: string; time: string } {
  const ms = new Date(at).getTime();
  const local = new Date(ms + timeZoneOffsetMinutes(ms, zone) * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return { date: dateInZone(ms, zone), time: `${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}` };
}

/** Two live jobs of one technician whose windows overlap. */
export interface FieldDoubleBooking {
  technicianId: string;
  jobIds: [string, string];
}

/**
 * Every pair of overlapping windows per technician among live jobs (`scheduled`, `en_route`,
 * `on_site`). Windows are half-open: one ending at 10:00 and one starting at 10:00 don't clash.
 */
export function fieldDoubleBookings(
  jobs: readonly {
    id: string;
    status: FieldJobStatus;
    scheduledStart: string | Date | null;
    scheduledEnd: string | Date | null;
    technicianIds: readonly string[];
  }[],
): FieldDoubleBooking[] {
  const live: readonly string[] = fieldJobLiveStatuses;
  const byTech = new Map<string, { id: string; start: number; end: number }[]>();
  for (const job of jobs) {
    if (!live.includes(job.status) || !job.scheduledStart || !job.scheduledEnd) continue;
    const start = new Date(job.scheduledStart).getTime();
    const end = new Date(job.scheduledEnd).getTime();
    for (const tech of job.technicianIds) {
      const list = byTech.get(tech) ?? [];
      list.push({ id: job.id, start, end });
      byTech.set(tech, list);
    }
  }
  const clashes: FieldDoubleBooking[] = [];
  for (const [technicianId, list] of byTech) {
    list.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length && list[j]!.start < list[i]!.end; j++)
        clashes.push({ technicianId, jobIds: [list[i]!.id, list[j]!.id] });
  }
  return clashes;
}

// ─── Input ──────────────────────────────────────────────────────────────────

const text = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => v || null)
    .nullable();
const revision = { expectedRevision: z.number().int().positive() };
const instant = z.iso.datetime({ offset: true });

/**
 * A drawn signature: a PNG data URL (its bytes must start with the PNG signature, which base64
 * encodes as `iVBORw0KGgo`).
 */
export const fieldSignatureSchema = z
  .string()
  .max(FIELD_SIGNATURE_MAX_LENGTH, "The signature image is too large")
  .regex(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/, "Draw a signature (a PNG image)");

export const fieldJobTypeCreateSchema = z.object({
  name: text(120),
  description: z.string().trim().max(2000).default(""),
  defaultDurationMinutes: z
    .number()
    .int()
    .min(5)
    .max(24 * 60)
    .default(60),
  /** A general checklist template (Checklists) the job records results against. */
  checklistTemplateId: z.uuid().nullable().default(null),
});
export const fieldJobTypeUpdateSchema = z
  .object({
    ...revision,
    name: text(120).optional(),
    description: z.string().trim().max(2000).optional(),
    defaultDurationMinutes: z
      .number()
      .int()
      .min(5)
      .max(24 * 60)
      .optional(),
    checklistTemplateId: z.uuid().nullable().optional(),
    status: z.enum(["active", "archived"]).optional(),
  })
  .refine((v) => Object.keys(v).length > 1, "Pass at least one field to change");

/** Where the job is: a delivery site of the customer, or its own address, or typed in. */
const siteFields = {
  /** A delivery site of the job's customer; null for the customer's own address. */
  siteId: z.uuid().nullable().optional(),
  /** Overrides what the site or customer gives (an address not in the register). */
  siteName: optionalText(200).optional(),
  siteAddress: optionalText(600).optional(),
  contactName: optionalText(200).optional(),
  contactPhone: optionalText(60).optional(),
  contactEmail: z.email().max(254).nullable().optional(),
};

const jobFields = {
  typeId: z.uuid(),
  title: text(200),
  description: z.string().trim().max(10_000).default(""),
  priority: z.enum(fieldJobPriorities).default("normal"),
  /** The day the job should happen by (a target; the window is set by scheduling). */
  dueOn: z.iso.date().nullable().default(null),
  /** Equipment serviced (Assets). */
  assetIds: z.array(z.uuid()).max(FIELD_JOB_MAX_ASSETS).default([]),
  /** A maintenance contract (Contracts). */
  contractId: z.uuid().nullable().default(null),
};

export const fieldJobCreateSchema = z.object({
  commandId: z.uuid(),
  customerId: z.uuid(),
  ...siteFields,
  ...jobFields,
  /** The service desk ticket (its task) this job is raised from. */
  ticketTaskId: z.uuid().nullable().default(null),
});

export const fieldJobUpdateSchema = z
  .object({
    ...revision,
    ...siteFields,
    typeId: z.uuid().optional(),
    title: text(200).optional(),
    description: z.string().trim().max(10_000).optional(),
    priority: z.enum(fieldJobPriorities).optional(),
    dueOn: z.iso.date().nullable().optional(),
    assetIds: z.array(z.uuid()).max(FIELD_JOB_MAX_ASSETS).optional(),
    contractId: z.uuid().nullable().optional(),
    workNotes: z.string().max(20_000).optional(),
  })
  .refine((v) => Object.keys(v).length > 1, "Pass at least one field to change");

/** Set the window and technicians, or clear both (`scheduledStart: null`) to unschedule. */
export const fieldJobScheduleSchema = z
  .object({
    ...revision,
    scheduledStart: instant.nullable(),
    scheduledEnd: instant.nullable(),
    technicianIds: z.array(z.uuid()).max(FIELD_JOB_MAX_TECHNICIANS).default([]),
  })
  .refine((v) => (v.scheduledStart === null) === (v.scheduledEnd === null), {
    path: ["scheduledEnd"],
    message: "Give both the start and the end of the window, or neither",
  })
  .refine((v) => !v.scheduledStart || !v.scheduledEnd || v.scheduledEnd > v.scheduledStart, {
    path: ["scheduledEnd"],
    message: "The window must end after it starts",
  })
  .refine(
    (v) =>
      !v.scheduledStart ||
      !v.scheduledEnd ||
      new Date(v.scheduledEnd).getTime() - new Date(v.scheduledStart).getTime() <=
        FIELD_JOB_MAX_WINDOW_HOURS * 3_600_000,
    { path: ["scheduledEnd"], message: "A window can't be longer than 7 days" },
  )
  .refine((v) => v.scheduledStart === null || v.technicianIds.length > 0, {
    path: ["technicianIds"],
    message: "Assign at least one technician",
  });

/** En route, arrive, depart, reopen: the revision read, and when (default now). */
export const fieldJobStepSchema = z.object({ ...revision, at: instant.optional() });
export const fieldJobCancelSchema = z.object({ ...revision, reason: text(2000) });

export const fieldJobPartSchema = z
  .object({
    ...revision,
    /** An item of the catalogue (Items); its name and unit are copied. */
    itemId: z.uuid().nullable().default(null),
    description: optionalText(200).default(null),
    quantity: z.number().finite().positive().max(1_000_000),
    unit: z.string().trim().max(24).default(""),
  })
  .refine((v) => v.itemId || v.description, {
    path: ["description"],
    message: "Choose an item or describe the part",
  });

export const fieldJobSignOffSchema = z.object({
  ...revision,
  /** The customer's name, as they typed it. */
  signedName: text(200),
  signature: fieldSignatureSchema,
});

export const fieldJobChecklistSchema = z.object({
  ...revision,
  /** One result per item of the job type's checklist; a failed item needs a note. */
  results: checklistCheckCreateSchema.shape.results,
  note: z.string().trim().max(2000).optional(),
});

export const fieldJobTimeSchema = z.object({
  minutes: z.number().int().min(1).max(1440),
  entryDate: z.iso.date().optional(),
  note: z.string().trim().max(2000).optional(),
  /** Whose time (default the caller; someone else needs an owner or admin). */
  userId: z.uuid().optional(),
  /** The team for the job's task, the first time time is logged on a job with no ticket. */
  teamId: z.uuid().optional(),
});

export const fieldJobListSchema = z.object({
  /** `open` (default): everything not signed off or cancelled. */
  status: z.enum([...fieldJobStatuses, "open", "all"]).default("open"),
  customerId: z.uuid().optional(),
  technicianId: z.uuid().optional(),
  typeId: z.uuid().optional(),
  scheduleId: z.uuid().optional(),
  ticketTaskId: z.uuid().optional(),
  contractId: z.uuid().optional(),
  /** Jobs whose window overlaps [from, to) (ISO dates in the workspace's time zone). */
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  /** Reference, title, description, notes, site and customer name. */
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const fieldDispatchSchema = z.object({
  /** First day shown (ISO date, workspace time zone). */
  from: z.iso.date(),
  /** Days shown: 1 (day) or 7 (week). */
  days: z.coerce.number().int().min(1).max(14).default(1),
});

const scheduleFields = {
  title: text(200),
  customerId: z.uuid(),
  siteId: z.uuid().nullable().default(null),
  typeId: z.uuid(),
  description: z.string().trim().max(10_000).default(""),
  priority: z.enum(fieldJobPriorities).default("normal"),
  contractId: z.uuid().nullable().default(null),
  every: z.number().int().min(1).max(365),
  unit: z.enum(fieldScheduleUnits),
  startsOn: z.iso.date(),
  endsOn: z.iso.date().nullable().default(null),
  /** Jobs are created this many days before their date. */
  leadDays: z.number().int().min(0).max(365).default(14),
};

export const fieldScheduleCreateSchema = z
  .object({ commandId: z.uuid(), ...scheduleFields })
  .refine((v) => !v.endsOn || v.endsOn >= v.startsOn, {
    path: ["endsOn"],
    message: "The end can't be before the start",
  });

export const fieldScheduleUpdateSchema = z
  .object({
    ...revision,
    title: text(200).optional(),
    siteId: z.uuid().nullable().optional(),
    typeId: z.uuid().optional(),
    description: z.string().trim().max(10_000).optional(),
    priority: z.enum(fieldJobPriorities).optional(),
    contractId: z.uuid().nullable().optional(),
    every: z.number().int().min(1).max(365).optional(),
    unit: z.enum(fieldScheduleUnits).optional(),
    endsOn: z.iso.date().nullable().optional(),
    leadDays: z.number().int().min(0).max(365).optional(),
    /** The next occurrence to generate (move it to skip or catch up). */
    nextDueOn: z.iso.date().optional(),
    status: z.enum(fieldScheduleStatuses).optional(),
  })
  .refine((v) => Object.keys(v).length > 1, "Pass at least one field to change");

export const fieldScheduleListSchema = z.object({
  status: z.enum([...fieldScheduleStatuses, "all"]).default("active"),
  customerId: z.uuid().optional(),
  contractId: z.uuid().optional(),
});

export type FieldJobTypeCreateInput = z.infer<typeof fieldJobTypeCreateSchema>;
export type FieldJobTypeUpdateInput = z.infer<typeof fieldJobTypeUpdateSchema>;
export type FieldJobCreateInput = z.infer<typeof fieldJobCreateSchema>;
export type FieldJobUpdateInput = z.infer<typeof fieldJobUpdateSchema>;
export type FieldJobScheduleInput = z.infer<typeof fieldJobScheduleSchema>;
export type FieldJobStepInput = z.infer<typeof fieldJobStepSchema>;
export type FieldJobCancelInput = z.infer<typeof fieldJobCancelSchema>;
export type FieldJobPartInput = z.infer<typeof fieldJobPartSchema>;
export type FieldJobSignOffInput = z.infer<typeof fieldJobSignOffSchema>;
export type FieldJobChecklistInput = z.infer<typeof fieldJobChecklistSchema>;
export type FieldJobTimeInput = z.infer<typeof fieldJobTimeSchema>;
export type FieldJobListQuery = z.infer<typeof fieldJobListSchema>;
export type FieldDispatchQuery = z.infer<typeof fieldDispatchSchema>;
export type FieldScheduleCreateInput = z.infer<typeof fieldScheduleCreateSchema>;
export type FieldScheduleUpdateInput = z.infer<typeof fieldScheduleUpdateSchema>;
export type FieldScheduleListQuery = z.infer<typeof fieldScheduleListSchema>;
