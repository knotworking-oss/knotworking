# Plan: service desk email threading and business hours

Follows [service desk](service-desk.md). Two items from its "Not in the first release" list.

## Email threading

Today a requester's emailed reply reaches the intake email relay as a new submission, so it opens a
second ticket. Replies should join their ticket as a public requester message.

- **Reference.** Each ticket has a thread reference `sd` + base32(task id) + base32(first 10 bytes of
  an HMAC of the task id), 44 lowercase characters. The HMAC key derives from the installation secret
  (`knotworking-service-desk-thread/v1`), like the status-link key. It's never stored, can't be forged
  and survives link rotation (the sender check below is what protects the ticket).
- **Outbound.** Reply emails carry `Message-ID: <{reference}.{message id}@{app host}>`,
  `In-Reply-To` and `References: <{reference}@{app host}>`, so mail clients thread them and the reply
  carries the reference back. A queue may set a **reply address** (the address the relay routes to the
  queue's intake form); the email's `Reply-To` is then that address plus-addressed with the reference
  (`support+{reference}@example.com`), so the local part may be at most 19 characters. The body carries
  a "reply above this line" marker.
- **Inbound.** The relay may pass `inReplyTo`, `references` and `to` (recipient addresses). Matching
  tries `inReplyTo`, then `references` from newest to oldest, then a plus-addressed recipient. The first
  reference that verifies names the ticket. The email threads only if the module is on, the ticket's
  task is live in the same workspace, its status link hasn't lapsed (30 days after resolution) and the
  relay-verified `from` equals the ticket's requester email. Otherwise it is a new submission as today.
- **Body.** Quoted text is stripped: everything from our marker, an "On … wrote:" line, an
  "-----Original Message-----" or `From:` header block, and trailing `>` lines. If nothing is left the
  whole text is kept.
- **Effects.** Same as a status-page reply: an inbound message (counted in the 20 per ticket per hour
  limit; over it the relay gets 429 and retries), `service_desk_reply_received`, and the two below.
  Relay retries are idempotent through an `email_delivery_key` on the message (the same message ID
  with a different body is a 409, like intake).
- **Reopening.** A requester reply (email or status page) to a ticket whose task is completed moves
  the task to the team's first unstarted state (else started, else backlog) through the normal task
  update, recorded as source `email` or `form`. Canceled tickets (declined or closed) aren't reopened:
  the message is still recorded and notified.

## Business hours and waiting on the requester

- **Schedule.** A queue gains an optional `schedule`: an IANA `timezone`, for each weekday up to four
  `HH:MM`–`HH:MM` windows (`24:00` ends at midnight), and up to 366 `closedDates`. Without a schedule
  targets run in calendar time, as before. A schedule needs at least one window.
- **Waiting on the requester.** Staff mark a ticket as waiting (`PATCH` the ticket with
  `waitingOnRequester`, or reply with `waitOnRequester: true`). That opens a row in
  `service_desk_pauses`; a requester reply, or staff clearing it, closes it. The status page shows
  "Waiting for your reply".
- **Clocks.** Still never stored. Working time is the schedule's open time; the resolution clock
  also skips pause intervals (an open pause runs until now, so its due time moves while it lasts). The
  first-response clock doesn't pause. A due time is the instant working time since creation reaches
  the target. At risk means a quarter or less of the target's working time remains before it. Core
  `serviceDeskClocks` does this in TypeScript, searching up to ten years ahead.
- **SQL.** The calendar due time is a lower bound of the working-time due time (open time and pauses
  can only delay it), so `breachedSql` stays as a prefilter for the breached list and the sweep, which
  then check each candidate with the core clocks.
- **Surfaces.** Queue editor: time zone, weekly hours, closed dates, reply address. Ticket panel:
  "Waiting on requester" toggle and a paused badge. MCP: queues show schedules, tickets show waiting,
  and the reply tool can set waiting.

## Delivery

One branch (`feat/service-desk-threading-hours`): migration (queue `schedule` and `reply_address`,
`service_desk_pauses`, message `email_delivery_key`), core, server, web, MCP, tests and docs.
