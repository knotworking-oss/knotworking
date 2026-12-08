# Service desk

The service desk turns requests into tickets with response and resolution targets, replies the
requester receives by email, and a status page the requester opens without an account. A ticket
is a task, so boards, lists, triage, automation, search and reports keep working on it.

Enable `service_desk` and its dependencies `tasks` and `intake` in `KNOTWORKING_MODULES` and in
the workspace's module selection. The service desk is off by default. Apply the database
migrations before running the new API. Requester email needs `SMTP_URL`. Without it, replies still
appear on the status page and are marked as not emailed.

## In the app

- **Service desk** (sidebar, Work group) lists tickets by queue: open, missed targets or resolved,
  newest first, with their first-response and resolution targets in words. Managers create and edit
  queues there: targets entered in hours, optional business hours and an optional reply address.
- **On a ticket's task page**, a Service desk panel shows the targets, the requester and the public
  conversation, with saved replies, file attachments and, for managers, **Copy status link** and **New link**. **Wait on
  requester** (or **Wait for their answer** when replying) pauses the resolution clock. A task in a
  team with an enabled queue offers **Track in {queue}** to open a ticket by hand.
- **Intake forms** can map Requester email and Requester name questions while the service desk is on.
- **The requester's page** is `/public/service-desk/{workspaceSlug}/{taskId}#{token}`.

## Queues and targets

Each team can have one queue (`POST /v1/workspaces/{slug}/service-desk/queues`, with service desk
**Manage**). A queue sets, for each task priority (urgent, high, medium, low and no priority), an
optional first-response time and resolution time in minutes, up to 365 days. Edits take the queue's
current `revision` and are refused with 409 if someone else saved first. A queue stays with its team,
and disabling it stops new tickets without changing existing ones.

### Business hours

Without a `schedule`, targets run in calendar time, around the clock. With one, they count only the
queue's open hours:

```json
{
  "timezone": "Europe/London",
  "week": {
    "mon": [{ "start": "09:00", "end": "17:00" }],
    "tue": [
      { "start": "09:00", "end": "12:30" },
      { "start": "13:30", "end": "17:00" }
    ],
    "wed": [],
    "thu": [],
    "fri": [],
    "sat": [],
    "sun": []
  },
  "closedDates": ["2026-12-25", "2026-12-28"]
}
```

`timezone` is an IANA zone. Each weekday has up to four `HH:MM` windows, in order and not
overlapping; `24:00` ends at midnight, and an empty day is closed. `closedDates` (up to 366, local
dates) are closed all day. A schedule needs at least one open window. Clock changes follow the time
zone. Omitting `schedule` on an edit keeps it; `null` returns to calendar time.

### Waiting on the requester

`PATCH /service-desk/tickets/{taskId}` with `waitingOnRequester: true` (or a reply with
`waitOnRequester: true`) marks an open ticket as waiting on the requester: its resolution clock
pauses until the requester replies (by email or on the status page) or staff set it back to `false`.
The first-response clock never pauses. Each wait is recorded as an interval in `service_desk_pauses`.
The status page shows **Waiting for your reply**.

### Due times

Due times are never stored. They're worked out from when the ticket was opened, the task's current
priority, the queue's current targets and business hours, any customer overrides, and the recorded waits: a target is due
once that much open time (less the waits, for resolution) has passed. While a ticket is waiting its
resolution due time moves later with the clock. A due time more than ten years out is capped there.

| State      | Meaning                                                                           |
| ---------- | --------------------------------------------------------------------------------- |
| `none`     | The priority has no target, or the ticket was resolved in time without a reply    |
| `on_track` | More than a quarter of the target's open time remains                             |
| `at_risk`  | A quarter or less remains                                                         |
| `breached` | The target passed without a response or resolution, or was met late               |
| `met`      | The first public reply, or the move to a completed or canceled state, was in time |

The first response is the first public reply. A ticket is resolved while its task is in a
completed or canceled state. Moving a ticket's task to another team keeps the ticket in its queue.

## Opening tickets

- **From Intake.** A submission that lands in a team with an enabled queue becomes a ticket in the
  same transaction. Forms can ask for **Requester email** and **Requester name**. The inbound
  email relay can pass the sender as `from` (see [Intake](intake.md#inbound-email-relay)). A reply
  to a ticket's email joins that ticket instead (see [Email replies](#email-replies)).
- **By hand.** `POST /service-desk/tickets` with a task of a queue team, an optional requester email
  and name, and an optional customer. Linking a customer needs Customers read access.

`PATCH /service-desk/tickets/{taskId}` changes the requester or customer. Replacing an existing
requester email needs service desk **Manage**, because the status link and replies go to it. It
revokes the old status link and drops replies still queued for email, even if the address is later
changed back.

### Customer matching and target overrides

With Customers active, the service desk links new tickets to an active customer by requester email.
It checks the customer's contact and active delivery-site contacts. A unique exact address wins.
Otherwise a unique email-domain match is used. Ambiguous matches leave the ticket unlinked. If
staff add a requester to an unlinked ticket, the same matching rules apply. Staff with Customers
read and ticket write access can link, change or unlink a customer from the ticket.

In **Service desk → Customer targets**, managers with Customers read access can set different
first-response and resolution targets for each priority. Each target can inherit the current
queue value, use a custom duration, or be switched off. Overrides apply across queues and use each
queue's business hours and the ticket's existing requester waits. Changes affect existing tickets
and the missed-target list as soon as they are read. With Customers inactive, or when the linked
customer is archived, the ticket uses the queue targets. The API reads and replaces the overrides at
`/service-desk/customer-targets/{customerId}`.

## Replies and internal notes

`POST /service-desk/tickets/{taskId}/replies` posts a public reply. Pass
`expectedRequesterEmail` (the address you wrote it for, or `null`) to have it refused with 409
`requester_changed` if the requester changed meanwhile; the web app always does. It appears on the status page
and, when the ticket has a requester email, is queued for email with the status link. A worker
sends queued email outside the request with at-least-once delivery, so a crash at the wrong moment
can send a reply twice. It retries with backoff and marks a message `failed` after ten attempts.
Task comments stay internal notes and are never shown to the requester.

### Saved replies

Managers create, edit and remove replies under **Service desk → Saved replies**. Each has a title,
a plain-text body and a scope of one queue or the whole workspace. In the ticket composer, choose
**Use a saved reply** and **Insert reply** to add it to the draft before sending.

| Placeholder          | Value                                                |
| -------------------- | ---------------------------------------------------- |
| `{{requester_name}}` | Requester's name, or “there” when blank              |
| `{{ticket_number}}`  | Task reference, falling back to the task ID          |
| `{{status_link}}`    | The current status link, filled in for the requester |
| `{{agent_name}}`     | Name of the member inserting the draft               |

The status link placeholder stays in the draft and is filled in when the requester reads the reply
or the server sends its email. Saved reply writes use a revision to catch concurrent edits.

### Public message attachments

Staff and requesters can attach up to five files to a reply, including a reply with no text. Each
reply shares the platform upload budget (`UPLOAD_MAX_BYTES`) across its files and uses the platform's
filename, type and storage rules. The entire reply and its file records are saved together.
Staff view files under the message on the ticket. Requesters download them using the HMAC status
link, which must belong to that ticket. Outbound mail lists the files and links to the status page.

The JSON reply routes still accept text-only requests. To upload files, post multipart form data
to `/replies/with-files` under the staff ticket or public status API. The `reply` field holds the same
JSON object as a text reply, and each file uses a `file` part. The public download route
`/v1/public/service-desk/{slug}/{taskId}/attachments/{attachmentId}` takes the status bearer token
and serves the file as a download.

## Email replies

Reply emails are threaded, so the requester's answer joins the ticket instead of opening another:

- Each ticket has a **thread reference**: `sd`, the task ID and an HMAC of it under a key derived
  from the installation secret, 44 lowercase characters. It is never stored, and nobody can make one
  without the secret.
- Every reply email has `Message-ID: <{reference}.{message}@{APP_URL host}>`, and `In-Reply-To` and
  `References: <{reference}@{APP_URL host}>`, so mail clients group the replies and an answer carries
  the reference back. The text starts its footer with `##- Please type your reply above this line -##`.
- A queue's optional **reply address** is the address your relay routes to the queue's intake form.
  With one, reply emails set `Reply-To` to its plus address, `support+{reference}@example.com`. The
  part before `@` can have at most 19 characters (plus addressing must keep the local part within 64)
  and no `+`. Without one, answers go to `MAIL_FROM`; route that to the intake form, or rely on the
  headers alone.

The relay passes `inReplyTo`, `references` and `to` (see [Intake](intake.md#inbound-email-relay)).
Knotworking checks `inReplyTo`, then `references` from the newest, then plus-addressed recipients, and
the first reference that verifies and names a ticket in the workspace decides. The email joins that
ticket only when the module is on, the relay-verified `from` is the ticket's requester email and the
ticket's status link hasn't lapsed (30 days after resolution). Anything else (another sender, no or
a forged reference, a lapsed ticket) is a new submission as before.

A threaded reply is a requester reply like one from the status page: quoted text is cut (from the
footer marker, an "On … wrote:" line, an "Original Message" separator, an Outlook `From:`/`Sent:`
block or a `-- ` signature, and trailing `>` lines; if nothing is left the whole text is kept), it
counts toward the 20 replies per ticket per hour (the relay gets 429 over it), and it's marked **by
email** on the task page. Retries with the same `messageId` are idempotent; the same `messageId` with
other text or files is refused with 409. The relay can pass an optional `attachments` array for a
threaded reply. Each object carries `filename`, `contentType` and base64-encoded `data`. The
same file count and decoded-byte limits apply. Files on unthreaded intake submissions are outside
this workflow.

## The requester's status page

Every reply email carries a link of the form
`{APP_URL}/public/service-desk/{workspaceSlug}/{taskId}#{token}`. The token is derived from the
installation secret and the ticket's nonce and is never stored. The web page sends it in the
`Authorization` header, and responses are `no-store`. The page shows the workspace name, the ticket
reference and title, a status (received, in progress, resolved, closed), when it was opened and last
updated, and the public conversation. It never shows comments, assignees, the queue or internal state
names.

The requester can reply from the page: up to 20 replies per ticket per hour and 10,000 characters
each. A requester reply, from the page or by email, notifies the assignee, or the queue's managers
when nobody is assigned, and ends any wait on the requester. A reply to a resolved (completed) ticket
reopens it: the task moves to its team's first unstarted state (else started, else backlog), recorded
like any state change with the source `form` (status page) or `email`. A closed (canceled or
declined) ticket stays closed; the reply is still recorded. The link stops working 30 days after the ticket is resolved, when the
module is switched off, or when a manager rotates it (`POST /service-desk/tickets/{taskId}/link`),
which revokes every copy sent so far.

## Satisfaction surveys

Turn on **Ask requesters to rate their support** in the queue editor. When a ticket moves to a
completed state, the requester gets an email with a survey link. The survey is also available from
the status page while the request is resolved. Add an optional comment and select **Good**, **Okay**
or **Bad** to submit. The first response for each completion is kept on the ticket.

The survey token uses a separate HMAC purpose from the status link and is derived when needed.
It expires after 30 days and is revoked if the requester changes, the ticket is reopened, or the
status link is rotated. A queue can switch off outstanding surveys. The requester can use the
survey token only to open and answer its survey.

**Queue satisfaction** on the service desk page shows invitations, responses and the counts by
rating for each queue. Ticket details show the ratings and comments, including prior completions
after reopening. The report uses all recorded survey invitations for the visible queue and excludes
deleted tasks.

## Access

| Level  | Can                                                                                                                |
| ------ | ------------------------------------------------------------------------------------------------------------------ |
| read   | See queues, tickets, targets and the conversation (also needs Tasks read)                                          |
| write  | Open tickets, reply to requesters, link a customer, mark tickets waiting on the requester (also needs Tasks write) |
| manage | Configure queues, saved replies and customer targets, copy or rotate a ticket's status link                        |

Personal API tokens can read tickets. Opening tickets, changing requesters, replying and marking
tickets waiting (`service_desk.reply`) and managing queues (`service_desk.manage_queues`) are API access switches that
are off by default, because they choose who receives external email. Copying or rotating a status link is always done by a person.

Queue and survey configuration uses the queue management token action. Saved reply and customer
target writes use `service_desk.manage_settings`, which is off by default.

## MCP

Agents read queues and tickets with `list_service_desk_queues`, `list_service_desk_tickets` and
`get_service_desk_ticket`. `reply_to_service_desk_ticket` and `set_service_desk_ticket_waiting` appear
only while `service_desk.reply` is allowed; a reply always names the requester it was written for and
can also mark the ticket as waiting. See [MCP](mcp.md).

`list_service_desk_canned_replies` lists saved replies for a queue or across the workspace.
`apply_service_desk_canned_reply` renders a draft for a ticket. Sending the draft is a separate
action using `reply_to_service_desk_ticket`.

## Notifications

`service_desk_sla_breached` (from the sweep, once per ticket and target) and
`service_desk_reply_received` go to the assignee, or to the queue's managers when nobody is assigned.
See [Notifications](notifications.md).

## Not yet

Customer login.
