# Contracts

The contracts register keeps every customer, supplier and other contract in one place: who it is
with, who owns it, its term, notice period and value, its documents, and the chain of renewals. The
due sweep reminds the owner before the notice deadline, before the end date, and when a contract
ended without being renewed or terminated.

`contracts` has no hard dependencies and is on by default, but opt-in per member: an admin grants
it under **Members → Module access** (`defaultAccess: "none"`). It is enhanced by **Customers** and
**Items**: with them, a contract can name a customer of the register or a supplier. Without them, the
other party is written in words. Apply the database migrations (`0153_contracts`) before running the
new API.

| Level  | Can                                                                 |
| ------ | ------------------------------------------------------------------- |
| read   | See the register, a contract, its terms and files                   |
| write  | Add contracts and drafts, edit draft and active terms, attach files |
| manage | Renew, terminate and delete                                         |

## In the app

- **Contracts** (sidebar, Operations) lists the register, soonest end first, with each term's type,
  party, owner, notice deadline, end date, value and status. Filter by status (current, active,
  expiring, expired, draft, terminated, renewed or all), a search of the reference, title, party and
  notes, owner, or "ending within N days". **New contract** adds one.
- **A contract's page** shows the party, term, notice period and the date by which notice must be
  given, auto-renew, value, notes and files. Edit, Activate (a draft), Renew, Terminate and Delete
  sit in the header, each shown to the access level it needs. **Terms** lists every term of the
  agreement, oldest first, with links between them.

## Terms, status and the notice deadline

A row is one **term**. Its stored status is `draft`, `active`, `terminated` or `renewed`. What it
reads as is derived on the workspace's calendar, so it is never stale:

- **Expiring**: an active term from its notice deadline or 30 days before its end date, whichever
  is earlier.
- **Expired**: an active term after its end date.
- An open-ended term (no end date) is never expiring or expired and has no notice deadline.

The **notice deadline** is the end date less the notice period in days. It is not stored. The
**auto-renew** flag says the agreement rolls over unless notice is given; the register never renews
a term on its own. Record the new term with Renew, so its dates and value are confirmed by a person.

## Renewing, terminating and deleting

- **Renew** (manage) records a successor term linked to this one (`previousId`), starting the day
  after this term ends unless another start date is given, with a new end date and optionally a new
  value and notes. The party, owner, type, auto-renew and notice period carry over. This term becomes
  `renewed` and read-only. Only an active term with an end date can be renewed, once; expiring and
  expired terms can.
- **Terminate** (manage) ends a draft or active term early with a date and reason. A terminated
  term is read-only.
- **Delete** (manage) removes a term from the register (soft delete; its files go with it). A term
  that was renewed can't be deleted while its successor exists; deleting the successor puts the
  renewed term back to active, as if the renewal had not been recorded.
- Edits carry `expectedRevision` and are refused with `409 revision_conflict` when the contract
  changed meanwhile. Creating and renewing take a `commandId`, so a retried request records once.

## Parties

At least one of a customer, a supplier or a named party is required, and all three may be set.
Linking or unlinking a customer needs Customers read access, and a supplier Items read access
(`404 module_inactive` when the module is off, `403 module_forbidden` without access). A reader who
can't open the linked module sees the link's id but not its name; search only matches names they can
read. A newly linked customer must be active.

## Files

Contract documents (the signed contract, schedules, variations, correspondence) attach to a term
as the `contract` attachment target, kind `document`. They follow Contracts access: read to list
and download, write to attach, the uploader or a manager to delete. Once a term is terminated or
renewed its files are locked: more can be added, none removed. The next term starts with no files.

## Alerts

The due sweep (see [Notifications](notifications.md)) sends, once per term:

| Type                  | When                                                                    |
| --------------------- | ----------------------------------------------------------------------- |
| `contract_notice_due` | From 30 days before the notice deadline until it passes                 |
| `contract_expiring`   | From 30 days before the end date until it passes                        |
| `contract_expired`    | After the end date of a term still active (within the 14-day look-back) |

Each goes to the owner while they can read Contracts, otherwise to the module's managers. Drafts,
terminated and renewed terms don't alert. A renewal is a new term, so it alerts afresh.

## API

All routes are under `/v1/workspaces/:slug`.

| Method and path                 | Access | Purpose                                                   |
| ------------------------------- | ------ | --------------------------------------------------------- |
| `GET /contracts`                | read   | The register; filters as above, `limit`/`offset` paging   |
| `POST /contracts`               | write  | Add a contract (`commandId`)                              |
| `GET /contracts/:id`            | read   | A term with its derived status, notice deadline and terms |
| `PATCH /contracts/:id`          | write  | Edit a draft or active term; `status: "active"` activates |
| `POST /contracts/:id/renew`     | manage | Record the next term (`commandId`, `expectedRevision`)    |
| `POST /contracts/:id/terminate` | manage | Terminate with `terminatedOn` and `reason`                |
| `DELETE /contracts/:id`         | manage | Remove a term from the register                           |

API tokens can read. Adding and editing (`contracts.edit`) and renewing, terminating and deleting
(`contracts.manage`) are token actions, off until an owner or admin allows them under
**Settings → API access**. The sync log carries `contract` entries with the id and revision only;
contracts are fetched on demand and are not in the bootstrap. Platform search covers documents and
tasks; the register has its own search (`q`).

## MCP

`list_contracts` and `get_contract` (also the `contracts` resource for `find_records` and
`get_record`), and `list_contracts_record_attachments` for files. `save_contract` (create or edit)
appears only while `contracts.edit` is allowed, `renew_contract` and `terminate_contract` only while
`contracts.manage` is. There is no delete tool.

Demo data is not seeded: like CRM and the service desk, the register starts empty.
