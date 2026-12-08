# Bookings

Bookings lets people book shared rooms, equipment and vehicles. Each bookable resource can have
rules (shortest and longest booking, how far ahead, a gap between bookings) and can need a
manager's approval. A resource can never be double-booked: the database refuses it, not only the
app.

Enable `bookings` in `KNOTWORKING_MODULES` and in the workspace's module selection. It's off by
default and has no hard dependencies. It works better with `assets` (a resource can be an asset of
the register) and `calendar` (a booking can be linked to a meeting). Apply the database migrations
before running the new API.

## In the app

The **Bookings** area (Work) has three pages:

- **Timeline** (`/<workspace>/bookings`): a day or week, one row per active resource, filtered by
  type (rooms, equipment, vehicles, other). Bookings show as blocks with who booked them; dashed
  blocks are waiting for approval, and the viewer's own bookings are highlighted. Drag across free
  time in a row (or click a cell for an hour) to open the booking form for that resource and time;
  click a block to open the booking. Days and weeks are the workspace's, in its time zone, so a day
  with a clock change has 23 or 25 hours.
- **My bookings** (`/bookings/mine`): what's coming up and recent bookings the viewer made, is
  booked for, or attends. Managers also see the bookings waiting for their approval.
- **Resources** (`/bookings/resources`): search and filter by type and status; managers add
  resources. A resource's page shows its rules, linked asset, upcoming bookings and files (photos
  and documents), with edit, archive and restore for managers.

A booking's page (`/bookings/<id>`) shows when, where, for whom, attendees, the linked meeting and
the decision or cancellation, with **Change**, **Cancel booking**, and for managers **Approve** and
**Reject**.

## Resources

A resource has a name, a type (`room`, `equipment`, `vehicle`, `other`), capacity, location and
description. While Assets is on and the manager can read it, a resource can be linked to an asset
of the register, one resource per asset (`409 asset_taken`); the asset must be active. Without
Assets, resources stand alone, and members who can't read the register see the link's id with
`asset: null`.

Rules (all optional):

| Rule                 | Meaning                                                           |
| -------------------- | ----------------------------------------------------------------- |
| `minDurationMinutes` | Shortest booking                                                  |
| `maxDurationMinutes` | Longest booking                                                   |
| `maxAdvanceDays`     | How far ahead a booking may start                                 |
| `bufferMinutes`      | Kept free before and after every booking (cleaning, handover)     |
| `requiresApproval`   | Bookings by people without `manage` wait for a manager's approval |

Resources are archived, never deleted. An archived resource keeps its bookings; nothing new can be
booked on it (`409 resource_archived`).

A resource's page takes attachments: photos of a room's layout, a vehicle's handbook or
equipment instructions (kinds `photo` and `document`). Writing them needs `write` on Bookings.

## Booking

A booking has a resource, a title, a start and end (ISO 8601 instants with an offset, so it never
depends on the caller's zone), who it is for (`bookedBy`, default the caller; another member needs
`manage`), who made it, attendees (members), notes and an optional meeting. While Calendar is on and
readable, `meetingId` links a workspace meeting; without it the link is refused
(`404 module_inactive` or `403 module_forbidden`) and hidden in responses (`meeting: null`).

Checks, in this order:

1. The resource is active.
2. Rules, except for managers: not starting more than 5 minutes in the past
   (`booking_in_the_past`), the shortest and longest booking (`booking_too_short`,
   `booking_too_long`) and the booking window (`booking_too_far_ahead`). Nobody books longer than
   31 days.
3. No pending or confirmed booking of the resource within the buffer either side
   (`409 booking_conflict`, with `details.bookingId` of the booking in the way). Touching bookings
   are fine when the buffer is 0.

All refusals are `409`. A resource that needs approval gives a non-manager's booking the status
`pending`. It holds the time until a manager approves (`confirmed`) or rejects it. A manager's own
bookings are confirmed straight away.

**Changing** a pending or confirmed booking (the booker, whoever made it, or a manager) can move it
in time or to another resource, rename it or change attendees, notes or the meeting.
`expectedRevision` refuses the change with `409 booking_changed` when someone changed it since. A
move is checked like a new booking; on a resource that needs approval, a non-manager's move goes
back to `pending`.

**Cancelling** (the same people) frees the time. Rejected and cancelled bookings are final and stay
as history.

### No double booking, in the database

Every write that places a booking takes the workspace's sync-log lock, then a transaction-scoped
advisory lock for the resource, checks the rules and buffer, and writes. The migration also adds a
trigger, `bookings_no_overlap`, that takes the same per-resource lock and refuses (SQLSTATE `23P01`,
`exclusion_violation`) any pending or confirmed booking whose `[starts_at, ends_at)` overlaps
another pending or confirmed booking of the resource, and a check that the end is after the start.
So a script or a second API instance writing straight to the table can't double-book either; the API
answers the trigger's refusal as `409 booking_conflict` too.

It's the guarantee of an `EXCLUDE USING gist (resource_id WITH =, tstzrange(starts_at, ends_at)
WITH &&)` constraint, without the `btree_gist` extension that embedded PGlite doesn't load. It relies
on Postgres's default `READ COMMITTED` isolation, which the API uses: after the lock, the trigger's
query sees the booking the previous lock holder committed. The buffer is a rule of the API, not of
the database.

## Free slots

`GET /bookings/free-slots?from&to&durationMinutes` (with `resourceId`, or `kind` and optionally
`minCapacity`) returns, per active resource with room, the whole free stretches of at least the
duration between `from` and `to` (at most 31 days apart), keeping each resource's buffer, starting
no earlier than now and within its booking window. Starts are rounded up to the quarter hour.
Resources whose longest booking is shorter than the duration are left out.

## Access

The module uses role-based access (members `write`, guests `read`).

| Level  | Can                                                                                                                                            |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| read   | See resources, the timeline, free slots and every booking                                                                                      |
| write  | Book for themselves, change and cancel bookings they made or are booked for                                                                    |
| manage | Add, edit, archive and restore resources; approve or reject; book for others, change or cancel any booking; skip the duration and window rules |

Personal API tokens can read, book, change and cancel like a person. Adding, changing, archiving and
restoring resources is a token action, `bookings.manage_resources` (Manage bookable resources), off
by default. Approving and rejecting are always a person's act ("Approve or reject bookings").

## API

| Route                                                                                     | Notes                                                                                   |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `GET /bookings/resources?q&kind&status&limit&offset`                                      | Resources, with their linked asset                                                      |
| `POST /bookings/resources`, `PATCH /bookings/resources/:id`                               | Manage; token action                                                                    |
| `POST /bookings/resources/:id/archive`, `…/restore`                                       | Manage; token action                                                                    |
| `GET /bookings/timeline?from&to&kind&resourceId`                                          | Active resources and their pending and confirmed bookings (31 days at most)             |
| `GET /bookings/free-slots`                                                                | See [Free slots](#free-slots)                                                           |
| `GET /bookings?resourceId&kind&from&to&mine&awaitingDecision&status&q&order&limit&offset` | Bookings; `status=active` is pending and confirmed; `awaitingDecision` is managers only |
| `POST /bookings`, `GET`/`PATCH /bookings/:id`                                             | Book, read and change                                                                   |
| `POST /bookings/:id/cancel`                                                               | `{ reason? }`                                                                           |
| `POST /bookings/:id/approve`, `…/reject`                                                  | `{ note? }`; manage; people only                                                        |

Everything is under `/v1/workspaces/:slug`.

## Sync and search

Resource metadata travels in the sync log as `booking_resource` (name, type, asset, capacity,
location, status, approval and revision). Bookings travel as `booking` with only their resource,
times, status, booker and revision, never the title, notes or attendees; open pages refresh from
it. Bookings themselves are read through the endpoints above. Resources are searched by name,
location and description (`q`), and bookings by title, notes and resource name (`q`).

## MCP

`list_booking_resources`, `get_booking_resource`, `list_bookings`, `get_booking` (also the
`booking_resources` and `bookings` catalogue resources), `find_free_booking_slots`,
`book_resource`, `change_booking` (needs the `revision` read), `cancel_booking` and
`list_bookings_record_attachments` (files on a resource).
`save_booking_resource` is listed only while `bookings.manage_resources` is allowed. There are no
tools to approve or reject. See [MCP](mcp.md).

## Notifications

| Type                         | When                                                       | Who                                                                                                                          |
| ---------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `booking_approval_requested` | A booking becomes pending (made or moved by a non-manager) | Everyone with `manage` on bookings, except whoever caused it                                                                 |
| `booking_decided`            | A manager approves or rejects a booking                    | Who it is for and who made it                                                                                                |
| `booking_cancelled`          | Someone cancels a booking                                  | Who it is for, who made it and attendees, except whoever cancelled; when people cancel their own booking, only its attendees |

All are created in the write transaction and go only to people who can still read bookings.

## Not yet

Recurring bookings, check-in and releasing no-shows, opening hours per resource, booking for people
outside the workspace, and maintenance windows. The `maintenance` module records recurring tasks
with due dates and work orders without a planned start and end, so there's no window to block yet;
an open breakdown work order on a linked asset could block bookings later.
