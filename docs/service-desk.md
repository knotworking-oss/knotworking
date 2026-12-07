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
  queues there, with targets entered in hours.
- **On a ticket's task page**, a Service desk panel shows the targets, the requester and the public
  conversation, with a reply box and, for managers, **Copy status link** and **New link**. A task in
  a team with an enabled queue offers **Track in {queue}** to open a ticket by hand.
- **Intake forms** can map Requester email and Requester name questions while the service desk is on.
- **The requester's page** is `/public/service-desk/{workspaceSlug}/{taskId}#{token}`.

## Queues and targets

Each team can have one queue (`POST /v1/workspaces/{slug}/service-desk/queues`, with service desk
**Manage**). A queue sets, for each task priority (urgent, high, medium, low and no priority), an
optional first-response time and resolution time in minutes, up to 365 days. Targets run in calendar
time. Edits take the queue's current `revision` and are refused with 409 if someone else saved first.
A queue stays with its team, and disabling it stops new tickets without changing existing ones.

Due times are never stored. They're worked out from when the ticket was opened, the task's
current priority and the queue's current targets:

| State      | Meaning                                                                           |
| ---------- | --------------------------------------------------------------------------------- |
| `none`     | The priority has no target, or the ticket was resolved in time without a reply    |
| `on_track` | More than a quarter of the target time remains                                    |
| `at_risk`  | A quarter or less remains                                                         |
| `breached` | The target passed without a response or resolution, or was met late               |
| `met`      | The first public reply, or the move to a completed or canceled state, was in time |

The first response is the first public reply. A ticket is resolved while its task is in a
completed or canceled state. Moving a ticket's task to another team keeps the ticket in its queue.

## Opening tickets

- **From Intake.** A submission that lands in a team with an enabled queue becomes a ticket in the
  same transaction. Forms can ask for **Requester email** and **Requester name**. The inbound
  email relay can pass the sender as `from` (see [Intake](intake.md#inbound-email-relay)).
- **By hand.** `POST /service-desk/tickets` with a task of a queue team, an optional requester email
  and name, and an optional customer. Linking a customer needs Customers read access.

`PATCH /service-desk/tickets/{taskId}` changes the requester or customer. Replacing an existing
requester email needs service desk **Manage**, because the status link and replies go to it. It
revokes the old status link and drops replies still queued for email, even if the address is later
changed back.

## Replies and internal notes

`POST /service-desk/tickets/{taskId}/replies` posts a public reply. Pass
`expectedRequesterEmail` (the address you wrote it for, or `null`) to have it refused with 409
`requester_changed` if the requester changed meanwhile; the web app always does. It appears on the status page
and, when the ticket has a requester email, is queued for email with the status link. A worker
sends queued email outside the request with at-least-once delivery, so a crash at the wrong moment
can send a reply twice. It retries with backoff and marks a message `failed` after ten attempts.
Task comments stay internal notes and are never shown to the requester.

## The requester's status page

Every reply email carries a link of the form
`{APP_URL}/public/service-desk/{workspaceSlug}/{taskId}#{token}`. The token is derived from the
installation secret and the ticket's nonce and is never stored. The web page sends it in the
`Authorization` header, and responses are `no-store`. The page shows the workspace name, the ticket
reference and title, a status (received, in progress, resolved, closed), when it was opened and last
updated, and the public conversation. It never shows comments, assignees, the queue or internal state
names.

The requester can reply from the page: up to 20 replies per ticket per hour and 10,000 characters
each. A reply notifies the assignee, or the queue's managers when nobody is assigned. It doesn't
reopen a resolved ticket. The link stops working 30 days after the ticket is resolved, when the
module is switched off, or when a manager rotates it (`POST /service-desk/tickets/{taskId}/link`),
which revokes every copy sent so far.

## Access

| Level  | Can                                                                         |
| ------ | --------------------------------------------------------------------------- |
| read   | See queues, tickets, targets and the conversation (also needs Tasks read)   |
| write  | Open tickets, reply to requesters, link a customer (also needs Tasks write) |
| manage | Create and edit queues, copy or rotate a ticket's status link               |

Personal API tokens can read tickets. Opening tickets, changing requesters and replying
(`service_desk.reply`) and managing queues (`service_desk.manage_queues`) are API access switches that
are off by default, because they choose who receives external email. Copying or rotating a status link is always done by a person.

## MCP

Agents read queues and tickets with `list_service_desk_queues`, `list_service_desk_tickets` and
`get_service_desk_ticket`. `reply_to_service_desk_ticket` appears only while `service_desk.reply` is
allowed, and always names the requester it was written for. See [MCP](mcp.md).

## Notifications

`service_desk_sla_breached` (from the sweep, once per ticket and target) and
`service_desk_reply_received` go to the assignee, or to the queue's managers when nobody is assigned.
See [Notifications](notifications.md).

## Not yet

Business hours and pausing targets while waiting on the requester, replies by email threading into
the same ticket (they arrive as new submissions), customer login, satisfaction surveys, canned
replies and attachments on public messages.
