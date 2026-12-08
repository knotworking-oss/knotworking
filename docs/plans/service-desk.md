# Plan: service desk

Item 13 of [modular industries](modular-industries.md). A `service_desk` module for teams that answer
requests from customers or colleagues: queues with response and resolution targets, replies the
requester receives by email, and a status page the requester opens without an account.

## Decisions

1. **Tickets are tasks.** A ticket is a task with a `service_desk_tickets` row beside it. Boards, lists,
   triage, automation, search, BI, followers and MCP task tools keep working. There's no second
   workflow, status model or queue engine.
2. **Intake is the front door.** Forms, the public form and the inbound email relay already create
   tasks in a Triage state. A team with an enabled queue turns those submissions into tickets. Staff
   can also open a ticket on any task in a queue team.
3. **The first release has no customer login.** Requesters get a status link and email replies. A
   customer portal needs its own identity model and is out of scope.
4. **Public replies and internal notes stay separate.** Task comments remain internal notes and are
   never shown to the requester. Requester-visible messages live in `service_desk_messages`.

## Module

`service_desk` depends on `tasks` and `intake` and is enhanced by `customers`. It's off by default
and has role-based default access. Its sync entries are invalidations (`service_desk_queue`,
`service_desk_ticket`). Ticket details and messages are fetched on demand, like Intake.

| Level  | Can                                                                         |
| ------ | --------------------------------------------------------------------------- |
| read   | See queues, tickets, targets and the conversation (also needs Tasks read)   |
| write  | Open tickets, reply to requesters, link a customer (also needs Tasks write) |
| manage | Create and edit queues and their targets, rotate a ticket's status link     |

Personal API tokens can read. Replying (`service_desk.reply`) and managing queues
(`service_desk.manage_queues`) are token actions that are off by default, because replies send
external email.

## Data

- `service_desk_queues`: one per team (unique). Name, enabled, and `targets` (JSON). For each task
  priority (`none`, `urgent`, `high`, `medium`, `low`) there's an optional first-response time and
  resolution time in minutes. Calendar time in the first release: no business hours or pauses.
- `service_desk_tickets`: `task_id` as the primary key (cascades with the task), workspace, queue,
  requester email and name (optional), optional `customer_id`, `access_nonce` for the status link,
  and `first_responded_at`. Due
  times aren't stored. They're derived from the ticket's creation time, the task's current
  priority and the queue's current targets, so changing a priority or a target can never leave a
  stale deadline. A ticket is resolved while its task is in a completed or canceled state.
- `service_desk_messages`: requester-visible conversation. Direction (`outbound` or `inbound`),
  optional staff author, plain-text body (≤ 10,000 characters, cleaned like intake text), and a
  durable email outbox state (`none`, `pending`, `sent`, `skipped`, `failed`) with lease, attempts,
  next attempt and last error, the same pattern as notification email.

## Behaviour

- **Opening a ticket.** If a submission lands in a team whose queue is enabled, a ticket row is
  written in the same transaction. The requester comes from the form's new optional targets
  `requesterEmail` and `requesterName`, or from the email relay's new optional `from` object. Staff
  can open a ticket on a live task of a queue team with `POST /service-desk/tickets`.
- **Targets.** First response is due at `created + targets[priority].firstResponseMinutes` until the
  first outbound message. Resolution is due at `created + targets[priority].resolutionMinutes` until
  the task is completed or canceled. Lists show each ticket as on track, due within 25% of its
  target, or breached.
- **Replying.** A staff reply creates an outbound message. If the ticket has a requester email, the
  message is queued for email with the status link, and a worker sends it outside the transaction
  with at-least-once delivery. SMTP is optional: without it, messages are marked `skipped` and the
  reply still shows on the status page. The first outbound message sets `first_responded_at`.
- **Status link.** `/public/service-desk/{workspaceSlug}/{taskId}#{token}`. The token is the HMAC of
  the task ID and the ticket's `access_nonce` under the installation secret. It's never stored, so
  every email can carry it. Rotating the nonce (manage) revokes all earlier links. The page shows the
  ticket reference, title, a three-step status (received, in progress, resolved), the opening and
  update times and the public conversation. It never shows comments, assignees or other internal
  fields. The link stops working 30 days after the ticket is resolved, or when the module is off.
- **Requester replies.** The requester can reply from the status page. That's an inbound message,
  limited to 20 per ticket per hour and 64 KiB per request. It notifies the assignee, or the queue's
  managers when there's no assignee (`service_desk_reply_received`). A reply doesn't reopen a
  resolved ticket in the first release. Staff reopen it as a normal state change.
- **Breaches.** The notification sweep adds `service_desk_sla_breached` (one per ticket and target,
  deduplicated) for the assignee, or the queue managers when there's no assignee, within the usual
  look-back window.

## Delivery

1. **Server (this branch):** core schemas and module definition, the migration, services, routes,
   sweep, email worker, notifications, token actions, route classification and tests. The intake
   requester targets and relay `from`. Docs: `docs/service-desk.md`, `modules.md`, `data-model.md`,
   `notifications.md`, `intake.md`.
2. **Web:** the Service desk page (queues and target editor, ticket list with target badges), a
   ticket panel on the task page (requester, targets, public conversation, reply box), the public
   status page, sidebar entry and `/design` showcase.
3. **MCP:** read-only `service_desk_queues` and `service_desk_tickets` resources and a
   `reply_to_service_desk_ticket` tool behind the token action.

## Not in the first release

Customer login.

## Follow-up releases

Business hours, pausing targets while waiting on the requester and inbound email threading
followed in [their own plan](service-desk-threading-hours.md). Saved replies, public attachments,
customer-specific targets and satisfaction surveys are documented in [Service desk](../service-desk.md).
