import type {
  ServiceDeskRating,
  ServiceDeskSchedule,
  ServiceDeskTargetOverrides,
  ServiceDeskTargets,
} from "@knotworking/core";
import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { teams, users } from "../schema";
import { customers } from "./customers";
import { pk, timestamps, ts, workspaceRef } from "./helpers";
import { tasks } from "./tasks";

/** One queue per team: the response and resolution targets its tickets are held to. */
export const serviceDeskQueues = pgTable(
  "service_desk_queues",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id),
    name: text("name").notNull(),
    enabled: boolean("enabled").notNull(),
    targets: jsonb("targets").$type<ServiceDeskTargets>().notNull(),
    /** Business hours the targets count against; null runs them in calendar time. */
    schedule: jsonb("schedule").$type<ServiceDeskSchedule>(),
    /** Where the email relay takes replies for this queue; reply emails plus-address it. */
    replyAddress: text("reply_address"),
    satisfactionSurvey: boolean("satisfaction_survey").notNull().default(false),
    revision: uuid("revision").notNull(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex("service_desk_queues_team_key")
      .on(t.workspaceId, t.teamId)
      .where(sql`${t.deletedAt} is null`),
  ],
);

/** A task handled as a ticket. Due times are derived, never stored (see core `serviceDeskClocks`). */
export const serviceDeskTickets = pgTable(
  "service_desk_tickets",
  {
    taskId: uuid("task_id")
      .primaryKey()
      .references(() => tasks.id, { onDelete: "cascade" }),
    workspaceId: workspaceRef(),
    queueId: uuid("queue_id")
      .notNull()
      .references(() => serviceDeskQueues.id),
    requesterEmail: text("requester_email"),
    requesterName: text("requester_name"),
    customerId: uuid("customer_id").references(() => customers.id),
    /** Rotating it revokes every status link sent so far. */
    accessNonce: text("access_nonce").notNull(),
    /** Bumped whenever the requester email changes, so queued email for a former requester is dropped. */
    requesterVersion: integer("requester_version").notNull().default(0),
    firstRespondedAt: ts("first_responded_at"),
    openedBy: uuid("opened_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("service_desk_tickets_created_idx").on(t.workspaceId, t.createdAt, t.taskId),
    index("service_desk_tickets_queue_idx").on(t.workspaceId, t.queueId, t.createdAt, t.taskId),
  ],
);

export const serviceDeskCannedReplies = pgTable(
  "service_desk_canned_replies",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    queueId: uuid("queue_id").references(() => serviceDeskQueues.id),
    title: text("title").notNull(),
    body: text("body").notNull(),
    revision: uuid("revision").notNull(),
    ...timestamps(),
  },
  (t) => [index("service_desk_canned_replies_scope_idx").on(t.workspaceId, t.queueId)],
);

export const serviceDeskCustomerTargets = pgTable("service_desk_customer_targets", {
  id: pk(),
  customerId: uuid("customer_id")
    .notNull()
    .unique()
    .references(() => customers.id, { onDelete: "cascade" }),
  workspaceId: workspaceRef(),
  targets: jsonb("targets").$type<ServiceDeskTargetOverrides>().notNull(),
});

export const serviceDeskSurveys = pgTable(
  "service_desk_surveys",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => serviceDeskTickets.taskId, { onDelete: "cascade" }),
    completedAt: ts("completed_at").notNull(),
    requesterVersion: integer("requester_version").notNull(),
    rating: text("rating").$type<ServiceDeskRating>(),
    comment: text("comment"),
    respondedAt: ts("responded_at"),
  },
  (t) => [
    uniqueIndex("service_desk_surveys_resolution_idx").on(t.taskId, t.completedAt),
    check("service_desk_surveys_rating_check", sql`${t.rating} in ('good', 'okay', 'bad')`),
  ],
);

export const serviceDeskMessageDirections = ["outbound", "inbound"] as const;
export const serviceDeskEmailStates = ["none", "pending", "sent", "skipped", "failed"] as const;

/** The requester-visible conversation. Task comments stay internal notes. */
export const serviceDeskMessages = pgTable(
  "service_desk_messages",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => serviceDeskTickets.taskId, { onDelete: "cascade" }),
    direction: text("direction").$type<(typeof serviceDeskMessageDirections)[number]>().notNull(),
    authorId: uuid("author_id").references(() => users.id, { onDelete: "set null" }),
    body: text("body").notNull(),
    /** Survey invitations share the outbox and are omitted from the conversation. */
    surveyId: uuid("survey_id").references(() => serviceDeskSurveys.id, { onDelete: "cascade" }),
    emailPayloadHash: text("email_payload_hash"),
    createdAt: ts("created_at").notNull().defaultNow(),
    // Durable outbox for the requester's copy (outbound only), like notification email.
    emailTo: text("email_to"),
    /** The ticket's `requester_version` when this was queued. */
    emailRequesterVersion: integer("email_requester_version"),
    emailState: text("email_state")
      .$type<(typeof serviceDeskEmailStates)[number]>()
      .notNull()
      .default("none"),
    emailAttempts: integer("email_attempts").notNull().default(0),
    emailNextAttemptAt: ts("email_next_attempt_at").notNull().defaultNow(),
    emailLeaseUntil: ts("email_lease_until"),
    emailLeaseToken: uuid("email_lease_token"),
    emailSentAt: ts("email_sent_at"),
    emailLastError: text("email_last_error"),
    /** An inbound reply by email: a digest of the relay's form and message ID, so retries are idempotent. */
    emailDeliveryKey: text("email_delivery_key"),
  },
  (t) => [
    index("service_desk_messages_ticket_idx").on(t.taskId, t.createdAt),
    uniqueIndex("service_desk_messages_delivery_key")
      .on(t.workspaceId, t.emailDeliveryKey)
      .where(sql`${t.emailDeliveryKey} is not null`),
    index("service_desk_messages_outbox_idx")
      .on(t.emailNextAttemptAt)
      .where(sql`${t.emailState} = 'pending'`),
    check("service_desk_messages_direction_check", sql`${t.direction} in ('outbound', 'inbound')`),
    check(
      "service_desk_messages_email_state_check",
      sql`${t.emailState} in ('none', 'pending', 'sent', 'skipped', 'failed')`,
    ),
    check(
      "service_desk_messages_email_check",
      sql`(${t.emailState} = 'none' and ${t.emailTo} is null) or (${t.direction} = 'outbound' and ${t.emailTo} is not null)`,
    ),
  ],
);

/**
 * Time a ticket spent waiting on the requester: its resolution clock doesn't run. At most one open
 * pause per ticket; a requester reply or staff close it.
 */
export const serviceDeskPauses = pgTable(
  "service_desk_pauses",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => serviceDeskTickets.taskId, { onDelete: "cascade" }),
    startedAt: ts("started_at").notNull().defaultNow(),
    startedBy: uuid("started_by").references(() => users.id, { onDelete: "set null" }),
    endedAt: ts("ended_at"),
    /** Null when the requester's reply (or nobody, on a resolved ticket) ended it. */
    endedBy: uuid("ended_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    index("service_desk_pauses_ticket_idx").on(t.taskId, t.startedAt),
    uniqueIndex("service_desk_pauses_open_key")
      .on(t.taskId)
      .where(sql`${t.endedAt} is null`),
    check("service_desk_pauses_order_check", sql`${t.endedAt} is null or ${t.endedAt} >= ${t.startedAt}`),
  ],
);
