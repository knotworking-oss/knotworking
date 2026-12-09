# Field service

The `field_service` module plans and records work at customer sites: jobs, their technicians and
windows, what happened on site, and the customer's sign-off. It depends on `customers` and is off
by default: name it in `KNOTWORKING_MODULES` (or `all`), switch it on for the workspace, and grant
members access (`defaultAccess: "none"`).

## Jobs

A job has a reference (`FJ-…`), a customer, a site, a type, a title and description, a priority
(`low`, `normal`, `high`, `urgent`) and an optional target date (`dueOn`).

**The site** is the customer's own address, or one of its delivery sites (Customers → a customer →
sites). The job copies the site's name, address and contact person, phone and email when it is
created or its site changes. A typed value overrides any of them, so an address that is not in the
register can still be used. Editing the customer later never changes an existing job.

**Status** runs `unscheduled → scheduled → en_route → on_site → completed → signed_off`:

| Action   | Route                                    | From                      | Who                                        |
| -------- | ---------------------------------------- | ------------------------- | ------------------------------------------ |
| Schedule | `POST …/jobs/:id/schedule`               | unscheduled, scheduled    | `write`; token action `field_service.jobs` |
| En route | `POST …/jobs/:id/en-route`               | scheduled                 | `write`; token action                      |
| Arrive   | `POST …/jobs/:id/arrive`                 | scheduled, en route       | `write`; a person only                     |
| Depart   | `POST …/jobs/:id/depart`                 | on site                   | `write`; a person only                     |
| Reopen   | `POST …/jobs/:id/reopen`                 | completed                 | `write`; token action                      |
| Sign off | `POST …/jobs/:id/sign-off`               | completed                 | `write`; a person only                     |
| Cancel   | `POST …/jobs/:id/cancel` (with a reason) | anything before completed | `write`; token action                      |

Every write names the `expectedRevision` it read (`409 revision_conflict` otherwise). Arrival and
departure keep who recorded them and when (`at`, default now, never more than five minutes ahead);
departure can't be before arrival.

## Scheduling and dispatch

Scheduling sets a window (`scheduledStart`, `scheduledEnd`, at most seven days) and one or more
technicians: members with Field service `write`. Clearing the window (`scheduledStart: null`) puts
the job back to `unscheduled` and takes its technicians off. Only a job that hasn't left yet can be
rescheduled.

`GET /field-service/dispatch?from=YYYY-MM-DD&days=1|7` is the dispatch board: the technicians, the
jobs whose windows overlap the period (days in the workspace's time zone), the unscheduled backlog
by target date, and **double bookings**: pairs of live jobs (scheduled, en route or on site) of one
technician whose windows overlap. A window ending at 10:00 and one starting at 10:00 don't clash.
Double booking is flagged, never refused; a job's page lists the jobs it clashes with.

`GET /field-service/my-jobs` lists the caller's scheduled, en route, on-site and completed jobs,
soonest first. The web page `/<workspace>/field-service/my-jobs` is laid out for a phone: each job
shows its window, address (with a map link), contact (with a call link) and the next action.

## On site

- **Work notes** on the job (`PATCH …/jobs/:id` with `workNotes`).
- **Photos and documents**: the job is an attachment target (`field_job`, kinds photo and document).
  Files stay with the job; once it is signed off or cancelled its files can no longer be deleted.
- **Parts used** (`POST …/jobs/:id/parts`, `DELETE …/jobs/:id/parts/:partId`): an item of the
  catalogue when the caller can read Items (its code, name and unit are copied), or a described
  part, with a quantity. A removed part stays on the job, struck through.
- **Equipment** serviced (`assetIds`, needs Assets).
- **Checklist** results (needs Checklists).
- **Time** (needs Time).

## Customer sign-off

`POST …/jobs/:id/sign-off` with `{ expectedRevision, signedName, signature }` on a completed job.
`signature` is the drawn signature as a PNG data URL (at most about 200 kB; its bytes must be a PNG).
The web page draws it on a canvas with a finger, pen or mouse. It is a person's act: API tokens are
refused, and there is no MCP tool.

**A signed-off job is immutable.** Every write path refuses with `409 job_signed_off`, and database
triggers refuse any change to a signed-off job and any added or changed technician, part or equipment
row on it, whatever the caller. (Deleting a user account may still clear the job's "who" columns,
and the rows go with their workspace.) Mistakes after sign-off are corrected outside the job (a credit
note, a new job). Cancelled jobs are final too (`409 job_cancelled`).

## Job types

`GET/POST /field-service/types`, `PATCH /field-service/types/:id` (`manage`; token action
`field_service.manage`): a name (unique in the workspace), description, default duration and,
with Checklists, a general checklist template. Archived types can't be chosen for new jobs.

## Recurring jobs

`GET/POST /field-service/schedules`, `PATCH /field-service/schedules/:id` (`manage`): a customer,
site, type, title and priority, repeating every N days, weeks or months from a start date (an
optional end date), with a lead time. Every 15 minutes, and on `POST
/field-service/schedules/:id/generate`, each active schedule creates an unscheduled job for every
occurrence due within its lead time (target date = the occurrence), at most 20 per run, and moves its
next occurrence on. An occurrence makes one job, however often generation runs. A schedule past its
end date becomes `ended`; `paused` stops generation; moving `nextDueOn` skips or catches up.

With Contracts, a schedule can name a maintenance contract. Generation follows the contract through
its renewals and only creates jobs while the term in force is active and not past its end date; the
jobs carry the contract.

## Soft dependencies

| Module         | What it adds                                                                                                                                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `items`        | Parts name an item of the catalogue                                                                                                                                                                                                                           |
| `assets`       | Equipment serviced on the job                                                                                                                                                                                                                                 |
| `checklists`   | A job type's checklist template; `POST …/jobs/:id/checklist` records its results on site as a Checklists check (a person only, needs Checklists `write`), once per job. A failed item raises the Checklists follow-up action as usual                         |
| `time`         | `POST …/jobs/:id/time` logs technician time on the job's task: the service desk ticket's when the job came from one, otherwise a task created in the team named the first time (`teamId`, needs Tasks `write`). The job shows minutes per person              |
| `invoicing`    | `POST /invoicing` with `kind: "field_job"` drafts an invoice from a signed-off job, through the same path as a client-services sign-off: labour (logged hours, or one visit) and each part, priced on the draft. A job bills once while its invoice is active |
| `service_desk` | A job created with `ticketTaskId` links to the ticket; the ticket panel lists its jobs and offers New field job                                                                                                                                               |
| `contracts`    | A job or recurring schedule names a maintenance contract                                                                                                                                                                                                      |

Linking a record of one of these modules needs read access to it (`404 module_inactive` when it is
off); linked records are shown only to readers of their module.

## Notifications

- `field_job_assigned`: a technician newly put on a job.
- `field_job_rescheduled`: a technician who stays on a job whose window moved, who is taken off it,
  or whose job is cancelled.
- `field_job_signed_off`: Field service managers and the job's creator.

All are created in the write transaction and skip the person who acted.

## Sync, search and API access

- Sync entities `field_job`, `field_job_type` and `field_job_schedule` carry ids and revisions only:
  open pages refresh and read through the routes above.
- Search kind `field_jobs` (reference, title, site, description and work notes) for readers of the
  module; the ⌘K menu lists matches.
- Token actions (Settings → API access, off by default): `field_service.jobs` (create, edit,
  schedule, en route, reopen, cancel, parts) and `field_service.manage` (types and recurring jobs).
  Arrival, departure, checklist results and sign-off are always a person.

## MCP

`list_field_jobs`, `get_field_job`, `list_my_field_jobs`, `get_field_dispatch_board`,
`list_field_job_types` and `list_field_job_schedules` read. `save_field_job`, `schedule_field_job`,
`mark_field_job_en_route`, `cancel_field_job` and `add_field_job_part` are offered while
`field_service.jobs` is allowed, and `save_field_job_schedule` while `field_service.manage` is. Files
on a job are listed by `list_field_service_record_attachments`. There are no tools for arrival,
departure, checklist results or sign-off.

## Web

`/<workspace>/field-service` (jobs, filters), `/field-service/jobs/new`, `/field-service/jobs/<id>`,
`/field-service/dispatch` (day and week timeline per technician; double bookings in red),
`/field-service/my-jobs`, `/field-service/schedules` and `/field-service/types`.

## Facilities

Jobs have no facility scope yet. They happen at customer sites, and every member with Field service
access sees every job. [Multi-site](plans/multi-site.md) phase 6 adds a dispatching-facility label for
filtering the dispatch board, and no Required facility on a job.
