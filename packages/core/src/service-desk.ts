import { z } from "zod";
import { priorityKeys, type Priority } from "./enums";

/**
 * Service desk
 * ------------
 * A ticket is a task with a `service_desk_tickets` row (see docs/service-desk.md). Due times are
 * never stored: they derive from the ticket's creation time, the task's current priority and the
 * queue's current targets, so the server, the web app and the sweep agree without recalculation.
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

/** A sensible starting point for a new queue (calendar time). */
export const defaultServiceDeskTargets: ServiceDeskTargets = {
  urgent: { firstResponseMinutes: 60, resolutionMinutes: 8 * 60 },
  high: { firstResponseMinutes: 4 * 60, resolutionMinutes: 24 * 60 },
  medium: { firstResponseMinutes: 8 * 60, resolutionMinutes: 3 * 24 * 60 },
  low: { firstResponseMinutes: 24 * 60, resolutionMinutes: 7 * 24 * 60 },
  none: { firstResponseMinutes: 24 * 60, resolutionMinutes: null },
};

export const serviceDeskQueueSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  teamId: id,
  enabled: z.boolean(),
  targets: serviceDeskTargetsSchema,
});
export type ServiceDeskQueueInput = z.infer<typeof serviceDeskQueueSchema>;

export const serviceDeskEmailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());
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

function clock(
  createdAt: Date,
  targetMinutes: number | null,
  doneAt: Date | null,
  now: Date,
): ServiceDeskClock {
  if (targetMinutes === null) return { dueAt: null, state: doneAt ? "met" : "none" };
  const due = new Date(createdAt.getTime() + targetMinutes * 60_000);
  const dueAt = due.toISOString();
  if (doneAt) return { dueAt, state: doneAt.getTime() <= due.getTime() ? "met" : "breached" };
  const left = due.getTime() - now.getTime();
  if (left < 0) return { dueAt, state: "breached" };
  return {
    dueAt,
    state: left <= targetMinutes * 60_000 * SERVICE_DESK_AT_RISK_SHARE ? "at_risk" : "on_track",
  };
}

/**
 * First-response and resolution clocks for one ticket. The server's SQL in
 * `apps/server/src/services/service-desk.ts` (`dueAtSql`) must agree with this.
 */
export function serviceDeskClocks(input: {
  targets: ServiceDeskTargets;
  priority: Priority;
  createdAt: Date;
  firstRespondedAt: Date | null;
  resolvedAt: Date | null;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const target = input.targets[priorityKeys[input.priority]];
  const firstResponse = clock(input.createdAt, target.firstResponseMinutes, input.firstRespondedAt, now);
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
    resolution: clock(input.createdAt, target.resolutionMinutes, input.resolvedAt, now),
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
