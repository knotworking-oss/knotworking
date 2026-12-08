# Plan: bookings

Item 16 of [modular industries](modular-industries.md). A `bookings` module for booking shared
rooms, equipment and vehicles: a register of bookable resources, bookings that can never overlap,
optional approval per resource, and a timeline to see what is free.

## Decisions

1. **Resources stand alone, and may point at an asset.** A bookable resource has its own name,
   type, capacity, location and description, so a workspace without the asset register can still
   book its meeting room. When `assets` is active and readable, a resource can be linked to an
   asset (one resource per asset). Assets is a soft dependency (`enhancedBy`).
2. **No overlap is a database rule, not only a service check.** A trigger on `bookings` takes a
   transaction-scoped advisory lock per resource and refuses (SQLSTATE `23P01`,
   `exclusion_violation`) a pending or confirmed booking whose `[starts_at, ends_at)` overlaps
   another pending or confirmed booking of the same resource. That is the same guarantee as an
   `EXCLUDE USING gist (resource_id WITH =, tstzrange(...) WITH &&)` constraint without needing
   the `btree_gist` extension, which embedded PGlite doesn't load by default. The service takes
   the same lock first so it can say which booking is in the way and also apply the resource's
   buffer.
3. **Times are instants.** Bookings store `timestamptz` start and end and the API speaks ISO
   instants. Days and weeks on the timeline, "today" and the booking window are decided in the
   workspace's time zone with the `time-zone.ts` helpers.
4. **Approval is per resource.** A resource can require approval. A booking on it by someone
   without `manage` starts `pending` (it already holds the slot) until a manager approves
   (`confirmed`) or rejects it. Approving and rejecting are always a person's act, like other
   approvals.
5. **Bookings are queried, resources are synced.** Resources are small reference data: their
   metadata travels in the sync log (`booking_resource`). Bookings are read through paginated and
   ranged endpoints; their sync entries carry only the id, resource, times, status, booker and
   revision so open timelines refresh.

## Module

`bookings` has no hard dependencies and is enhanced by `assets` (link a resource to an asset) and
`calendar` (link a booking to a meeting). It's off by default (`defaultActive: false`) and uses
role-based default access (members write, guests read), like the other shared workspace workflows.

| Level  | Can                                                                                                                                                 |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| read   | See resources, the timeline, free slots and every booking                                                                                           |
| write  | Book for themselves, change and cancel their own bookings                                                                                           |
| manage | Add, edit, archive resources and their rules; approve or reject; book for, change or cancel anyone's booking; outside the duration and window rules |

Personal API tokens can read, book, change and cancel like a person. Managing resources is a token
action (`bookings.manage_resources`), off by default. Approving or rejecting is person-only.

## Data

- `booking_resources`: workspace, name, kind (`room`, `equipment`, `vehicle`, `other`), optional
  `asset_id` (unique among live resources), capacity, location, description, status (`active`,
  `archived`), `requires_approval`, rules (`min_duration_minutes`, `max_duration_minutes`,
  `max_advance_days`, `buffer_minutes`) and a revision. Archived, never deleted.
- `bookings`: workspace, resource, title, `starts_at`/`ends_at` (check: end after start),
  `booked_by` (who it is for), `created_by`, `attendee_ids` (members), notes, optional
  `meeting_id`, status (`pending`, `confirmed`, `rejected`, `cancelled`), the decision (by, at,
  note), the cancellation (by, at, reason) and a revision.

## Behaviour

- **Booking.** The resource must be active. The service checks, under the resource lock: end after
  start, not in the past (managers may record past bookings), the duration rules and the booking
  window (managers are exempt), then no pending or confirmed booking within the buffer either side.
  A conflict is `409 booking_conflict` naming the booking in the way.
- **Changing** time, resource, title, attendees, notes or meeting with `expectedRevision`. A new
  time or resource is checked like a new booking; on an approval resource a non-manager's change
  sends the booking back to `pending`.
- **Cancelling**: the booker or a manager, while pending or confirmed. Rejected and cancelled
  bookings free the slot and never come back.
- **Notifications** (in the write transaction): `booking_approval_requested` to the resource's
  managers; `booking_decided` to the booker; `booking_cancelled` to the booker and attendees when
  someone else cancels.
- **Free slots**: for one resource or a kind, between two instants, slots of at least a duration
  that respect existing bookings and the buffer. For the timeline and the MCP server.
- **Maintenance windows are not built.** The `maintenance` module records recurring tasks with due
  dates and work orders without a planned start and end, so there is no window to block. An open
  breakdown work order on a linked asset could block bookings later.

## Delivery

One branch (`feat/bookings`): core schemas and the module definition, the migration (with the
overlap trigger), services, routes, notifications, token action, route classification and tests;
the web pages (timeline with drag-to-book, my bookings, resources, a resource, a booking), sidebar
area and `/design` showcase; MCP tools (resources, bookings, free slots, book, change, cancel);
docs (`docs/bookings.md`, `modules.md`, `data-model.md`, `notifications.md`, `mcp.md`) and demo
data.

## Not in the first release

Recurring bookings, check-in and auto-release of no-shows, per-resource opening hours, booking on
behalf of people outside the workspace, and blocking resources for maintenance.
