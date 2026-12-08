/**
 * Bookings module (`bookings`): bookable rooms, equipment and vehicles, and their bookings. See
 * docs/bookings.md and `@knotworking/core` bookings.ts.
 *
 * Resources are archived, never deleted. Bookings are never deleted either: rejected and cancelled
 * ones stay as history and free the slot.
 *
 * No overlap: the migration adds a trigger (`bookings_no_overlap`) that takes a per-resource
 * advisory lock and refuses, with SQLSTATE 23P01 (`exclusion_violation`), a pending or confirmed
 * booking whose `[starts_at, ends_at)` overlaps another pending or confirmed booking of the same
 * resource. Drizzle doesn't model triggers, so it lives only in the SQL.
 */
import type { BookingResourceKind, BookingResourceStatus, BookingStatus } from "@knotworking/core";
import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "../schema";
import { assets } from "./assets";
import { meetings } from "./calendar";
import { pk, timestamps, ts, workspaceRef } from "./helpers";

const userRef = (name: string) => uuid(name).references(() => users.id, { onDelete: "set null" });

export const bookingResources = pgTable(
  "booking_resources",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    name: text("name").notNull(),
    kind: text("kind").$type<BookingResourceKind>().notNull(),
    /** The asset of the register this resource is (assets module); one live resource per asset. */
    assetId: uuid("asset_id").references(() => assets.id),
    capacity: integer("capacity"),
    location: text("location"),
    description: text("description"),
    status: text("status").$type<BookingResourceStatus>().notNull().default("active"),
    /** Bookings by people without manage start pending until a manager decides. */
    requiresApproval: boolean("requires_approval").notNull().default(false),
    minDurationMinutes: integer("min_duration_minutes"),
    maxDurationMinutes: integer("max_duration_minutes"),
    /** How far ahead a booking may start. */
    maxAdvanceDays: integer("max_advance_days"),
    /** Minutes kept free before and after every booking. */
    bufferMinutes: integer("buffer_minutes").notNull().default(0),
    /** Bumped on every change; an update may name the revision it was based on. */
    revision: integer("revision").notNull().default(1),
    createdBy: userRef("created_by"),
    ...timestamps(),
  },
  (t) => [
    index("booking_resources_workspace_idx").on(t.workspaceId, t.kind, t.status, t.name),
    uniqueIndex("booking_resources_asset_key")
      .on(t.assetId)
      .where(sql`${t.deletedAt} is null and ${t.assetId} is not null`),
    check("booking_resources_capacity_check", sql`${t.capacity} is null or ${t.capacity} > 0`),
    check("booking_resources_buffer_check", sql`${t.bufferMinutes} >= 0`),
    check(
      "booking_resources_duration_check",
      sql`${t.minDurationMinutes} is null or ${t.maxDurationMinutes} is null or ${t.minDurationMinutes} <= ${t.maxDurationMinutes}`,
    ),
  ],
);

export const bookings = pgTable(
  "bookings",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    resourceId: uuid("resource_id")
      .notNull()
      .references(() => bookingResources.id),
    title: text("title").notNull(),
    startsAt: ts("starts_at").notNull(),
    endsAt: ts("ends_at").notNull(),
    /** Who the booking is for. */
    bookedBy: userRef("booked_by"),
    createdBy: userRef("created_by"),
    /** Members taking part, besides the booker. */
    attendeeIds: uuid("attendee_ids")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    notes: text("notes"),
    /** The workspace meeting the booking is for (calendar module). */
    meetingId: uuid("meeting_id").references(() => meetings.id, { onDelete: "set null" }),
    status: text("status").$type<BookingStatus>().notNull().default("confirmed"),
    decidedBy: userRef("decided_by"),
    decidedAt: ts("decided_at"),
    decisionNote: text("decision_note"),
    cancelledBy: userRef("cancelled_by"),
    cancelledAt: ts("cancelled_at"),
    cancelReason: text("cancel_reason"),
    revision: integer("revision").notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    index("bookings_resource_start_idx").on(t.resourceId, t.startsAt),
    index("bookings_workspace_start_idx").on(t.workspaceId, t.startsAt),
    index("bookings_booked_by_idx").on(t.bookedBy, t.startsAt),
    index("bookings_workspace_status_idx").on(t.workspaceId, t.status, t.startsAt),
    index("bookings_meeting_idx").on(t.meetingId),
    check("bookings_time_check", sql`${t.endsAt} > ${t.startsAt}`),
  ],
);
