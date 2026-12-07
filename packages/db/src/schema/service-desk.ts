import type { ServiceDeskTargets } from "@knotworking/core";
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
  },
  (t) => [
    index("service_desk_messages_ticket_idx").on(t.taskId, t.createdAt),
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
