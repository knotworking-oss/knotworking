# Field service: plan

Item 14 of [modular industries](modular-industries.md): jobs at customer sites, scheduling and on-site
sign-off. Module id `field_service`, hard dependency `customers`, `defaultAccess: "none"`,
`defaultActive: false` (an administrator opts in, like the service desk).

## Scope

- **Sites**: a job's site is the customer's own address or one of its delivery sites
  (`customer_delivery_sites`, owned by Customers). The job copies the site's name, address and
  contact when it is created or the site changes, so later edits to the customer don't rewrite a job
  and a site with no record can still be typed in.
- **Job types** (`field_job_types`): name, default duration, an optional checklist template
  (Checklists), active/archived. Managers maintain them.
- **Jobs** (`field_jobs`): reference `FJ-…`, customer, site snapshot, type, title, description,
  priority (`low`, `normal`, `high`, `urgent`), a target date, and status `unscheduled → scheduled →
en_route → on_site → completed → signed_off`, or `cancelled` from anything before `completed`. A
  completed job can be reopened (back to `on_site`) until it is signed off.
- **Scheduling**: a window (`scheduled_start`, `scheduled_end`) and one or more technicians
  (`field_job_technicians`, members with Field service `write`). Scheduling needs both; clearing the
  window puts the job back to `unscheduled`. The dispatch board (`GET /field-service/dispatch`)
  returns a day or week of scheduled jobs per technician and the double bookings: two live jobs of
  one technician whose windows overlap (`fieldDoubleBookings` in core, shared with the web).
  Double booking is flagged, never refused.
- **On site**: arrival and departure timestamps (`arrive` and `depart` are a person's record:
  `forbidTokens`), work notes, photos as attachments (target `field_job`, kinds photo and document,
  locked once signed off or cancelled), parts used (`field_job_parts`: an item of Items when the
  caller can read it, else a description; quantity and unit; removed parts stay with `removed_at`).
- **Customer sign-off**: a typed name and a drawn signature (a PNG data URL, at most 200 kB, checked
  by its magic bytes) on a completed job. A person's act (`forbidTokens`). Once signed off the job
  is immutable: every write path refuses with `409 job_signed_off`, and database triggers refuse any
  change to a signed-off job and to its technicians, parts or assets (the
  ERP integrity conventions of 6e33868: workspace-scoped composite keys, append-or-void history,
  attributed acts).

## Soft dependencies (`enhancedBy`)

| Module         | What it adds                                                                                                                                                                                                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `items`        | Parts used name an item of the catalogue (`itemId`, code, name and unit copied).                                                                                                                                                                                           |
| `assets`       | Equipment serviced on the job (`field_job_assets`).                                                                                                                                                                                                                        |
| `checklists`   | A job type names a general checklist template; the job records its results through the Checklists module's own check (`recordChecklistCheck`, person-only), linked by `checklist_check_id`.                                                                                |
| `time`         | Technician time on the job: time entries on the job's task. The task is the service desk ticket the job came from, or one created in a team the caller picks the first time time is logged. The job shows logged minutes per person.                                       |
| `invoicing`    | A draft invoice from a signed-off job through the same path as a client-services sign-off: `POST /invoicing` with `kind: "field_job"`; the source is claimed so it bills once. Lines: labour (logged hours when Time is on, else one visit) and each part, prices pending. |
| `service_desk` | Create a job from a ticket (`ticketTaskId`); the job links to the ticket and the ticket panel lists its jobs.                                                                                                                                                              |
| `contracts`    | A recurring schedule (and the jobs it makes) can name a maintenance contract. Generation follows the contract through renewals and stops once its term has ended or it was terminated.                                                                                     |

## Recurring jobs

`field_job_schedules`: customer, site, type, title, priority, optional contract, every N days, weeks
or months from a start date (optional end), a lead time in days and the next occurrence. A sweep
(every 15 minutes, and `POST /field-service/schedules/:id/generate` on demand) creates an
`unscheduled` job with that target date for each occurrence within the lead time, at most 20 per
schedule per run. `unique(schedule_id, occurrence_on)` keeps generation idempotent across API
instances.

## Notifications

Created in the write transaction, filtered by module access like every module notification:

- `field_job_assigned`: to technicians newly put on a job.
- `field_job_rescheduled`: to technicians who stay on a job whose window moved, and to those taken off it.
- `field_job_signed_off`: to Field service managers and the job's creator.

## Access

- Read: list, detail, dispatch board, my jobs, types, schedules.
- `write`: create and edit jobs, schedule, en route, arrive, depart, reopen, cancel, parts, sign-off.
- `manage`: job types and recurring schedules.
- Token actions (off by default): `field_service.jobs` (create, edit, schedule, en route, reopen,
  cancel, parts; `write`) and `field_service.manage` (types and schedules; `manage`).
- Person-only: arrival and departure, checklist results, customer sign-off.

## Sync, search, MCP

- Sync entities `field_job`, `field_job_type`, `field_job_schedule`: ids and revisions only; pages
  read through queries.
- Search kind `field_jobs` (reference, title, description, notes, site), for readers of the module.
- MCP: list/get jobs, my jobs, dispatch board, types and schedules; save, schedule, en route,
  cancel and parts behind `field_service.jobs`; save schedule behind `field_service.manage`. No
  arrival, departure, checklist or sign-off tools (person-only).

## Web

`/<workspace>/field-service` (jobs), `/jobs/new`, `/jobs/<id>`, `/dispatch` (day/week timeline per
technician, double bookings flagged), `/my-jobs` (phone-first list with the next action),
`/schedules`, `/types`. Sidebar area, live refresh, `/design` entry, invoicing source link and a
ticket panel link.

## Commits

1. Server: core, schema and migration, services, routes, sweep, notifications, search, tests, docs.
2. Web.
3. MCP.
