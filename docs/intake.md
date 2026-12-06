# Intake and triage

Enable `intake` and its dependency `tasks` in `KNOTWORKING_MODULES` and in the workspace's module selection. Intake is off in the default installation. Apply the database migrations before running the new API.

1. In **Settings → Teams**, add a **Triage** workflow state to each receiving team. Keep a regular open state and a Done state. Add a Canceled state for declines and duplicates.
2. In **Intake → New form**, choose the receiving team, optional linked project, triage state and default acceptance state. Add fields, label them and mark required answers. A title is required. Other task fields are description, priority, estimate, start and due dates. Task custom fields may be workspace-wide or match the selected team/project. Intake supports text, number, date, checkbox, URL and single/multi-select custom fields. Person fields, assignees, attachments and arbitrary task properties are excluded.
3. Set visibility to **Workspace members** or **Public link** and enable the form. Members submit from Intake. Share the public form URL from the form list. Clearing **Enabled** stops all deliveries to that form.
4. Open **Team triage** and select a team. Accept moves the existing request to the configured open state or another open state you choose. Decline moves it to Canceled. Mark duplicate creates the standard duplicate-of link and also moves it to Canceled. Snoozed requests return to the active queue on the next refresh after their deadline. The web queue offers a 24-hour snooze and early wake. The API accepts an offset-bearing ISO date-time up to 90 days ahead.

The queue includes tasks in any live Triage state. Task permissions remain workspace-scoped. Reading the queue needs both Intake and Tasks read access. Submitting internally and deciding triage need write in both. Managing forms also needs Intake manage, and personal API tokens need the `intake.manage_forms` switch. Intake managers with Tasks write access receive an Inbox notice. Anonymous submissions send no notification email. Pending form and relay tasks must be advanced through Intake. Resolve them before disabling the module.

## Public form API and abuse controls

Use `GET /v1/public/intake/{workspaceSlug}/{formId}` to fetch the current questions, revision UUID and signed challenge. Submit JSON to the same path with `key` (a UUID chosen once for the intended submission), `revision`, `challenge` and an `answers` object keyed by task target or custom field UUID. Leave the optional `website` field empty. The response is HTTP 202 with `{"received":true}`. The corresponding signed-in endpoint is `POST /v1/workspaces/{slug}/intake/forms/{formId}/submit` and returns the task ID.

Reuse the original key and answers after a timeout. You may refresh an expired challenge and keep the original key. The API recognizes a retry under the same form, channel and member identity while the route is available. A different payload under the same key returns 409. Distinct submissions need distinct keys. Deduplication is a delivery guarantee and does not attempt to identify semantically similar requests.

Public routes share the installation's existing per-client limit of 30 requests per minute per API process. Each form also accepts up to 30 new public deliveries and 120 new relay deliveries per rolling hour across replicas. Replays do not consume the persistent delivery budget. Configure trusted client-IP forwarding on the web proxy and keep the API port private. Requests are bounded to 64 KiB. Public challenges expire after two hours. You can add an edge rate limiter or bot filter for widely shared forms. No CAPTCHA service is required. The public form exposes only its name, revision, mapped questions/options and challenge. Routing, task IDs and queue contents stay behind workspace authorization.

## Inbound email relay

Set `INTAKE_EMAIL_SECRET` to a randomly generated secret of at least 32 characters on the API server and restart. Enable **Allow inbound email relay** on the receiving form. Configure your inbound mail service or local MTA adapter to map a recipient address to the workspace slug and form UUID. The relay must verify its provider's inbound request before forwarding and apply its own sender policy. Mail addresses and provider routing live in that relay configuration.

Compute the form's Bearer credential as the lowercase hex HMAC-SHA256 of the UTF-8 string `knotworking-intake-email/v1:{workspaceSlug}:{formId}`, keyed by the UTF-8 installation relay secret. Give each relay only the derived credentials it needs. Rotating the installation secret invalidates all derived credentials. A workspace slug change requires regenerating that workspace's credentials.

Have the relay POST JSON to `/v1/public/intake/{workspaceSlug}/{formId}/email` with `Authorization: Bearer <derived credential>`. Through the web reverse proxy prepend `/api` to that path. Use HTTPS for external relay traffic. The JSON has three string properties.

| Property    | Contract                                                                                                                                                               |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messageId` | Stable, printable ASCII identifier, 1–512 characters, reused with the same payload on every delivery retry. Use a provider identifier or normalized header Message-ID. |
| `subject`   | Up to 512 characters, mapped to the required task title.                                                                                                               |
| `text`      | Decoded plain-text body, up to 10,000 characters, mapped only if the form includes Description.                                                                        |

Use the same relay delivery identifier for every retry. Handle 202 as accepted, back off on 429, and investigate a persistent 4xx before replaying. An email-enabled form can require title and description, since those are the only email mappings. The API accepts normalized JSON. Parsing MIME, converting HTML-only mail to text, message size policy, attachment handling and mailbox hosting belong to the relay. Knotworking stores the submitted text as validated document text and never executes or renders it as HTML. Public and relay tasks have a null creator and record their source as `form` or `email`.

## Task and sync behavior

A submission, its mapped values, activity and retry receipt commit together using the standard task services. The close and duplicate outcomes use normal task lifecycle fields and links. For submitted tasks the `task_created` automation event becomes eligible on first acceptance, when custom fields and the accepted state are present. Acceptance also emits the usual state-change event. Declines and duplicate decisions do not trigger task automation. Triage tasks remain open for the task window, Board and BI state category.

Intake form and triage records are fetched on demand. Their sync entries are invalidations scoped to the Intake module. The task and mapped custom-field values follow Tasks visibility. MCP exposes read-only `intake_forms` and `intake_triage` resources. Existing task tools can read the resulting work within Tasks permissions.

## Verify an upgrade

Use a disposable PostgreSQL database and a local app instance for this check.

1. On the revision before the upgrade, migrate and seed the demo workspace. Record the existing task count. Switch to the target revision, run `pnpm db:migrate`, and confirm that the original tasks are still present.
2. Sign in as the demo owner. Add a Triage state to Operations and create an enabled public form for that team. Set the default acceptance state to Todo and enable the inbound email relay.
3. Open the public link in a signed-out browser session and submit a request. Confirm that the form acknowledges receipt.
4. Send an email through a local SMTP relay configured to forward to the form as described above. Replay the same message with the same delivery identifier and confirm that the queue contains one task for it.
5. In the Operations queue, accept the public request using the default state and the email request using In Progress. Confirm that both leave the queue and that the two submitted tasks now have the chosen states, with sources of `form` and `email` respectively.

The initial verification upgraded a PostgreSQL 17 demo database through migrations 0142–0149 and retained all 25 seeded tasks. Both submissions passed triage in Chromium. A separate local SMTP test confirmed that replaying a message returned HTTP 202 without creating a second task and that disabling the form stopped further delivery. Production mail-provider routing still needs to be verified on the deployment that will receive mail.
