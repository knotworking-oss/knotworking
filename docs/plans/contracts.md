# Plan: contracts

Item 15 of [modular industries](modular-industries.md). A `contracts` module: one register of customer
and supplier contracts (and any other agreement), with the dates that matter, renewals as a linked
chain of terms, and alerts before notice deadlines and expiry.

## Decisions

1. **One row per term.** A contract row is one term of an agreement. Renewing creates a successor row
   (`previous_id`) and marks the old term `renewed`, so values, dates and files of each term stay as
   they were. The chain of terms is the renewal history.
2. **Expiring and expired are derived.** Only `draft`, `active`, `terminated` and `renewed` are stored.
   An active term reads as `expiring` from its notice deadline or 30 days before its end (whichever
   is earlier) and as `expired` after its end date, worked out on the workspace's calendar. Nothing
   goes stale and no job rewrites rows. Filters use the same rule in SQL.
3. **No hard dependencies.** The counterparty is a customer (Customers), a supplier (Items), or a free
   text party, and any combination. Linking needs read access to the other module (`404
module_inactive` when it is off); links a reader can't open come back as `null` (`hideUnreadableLinks`).
4. **Auto-renew is information, not automation.** The auto-renew flag and notice period tell people
   when they must act. The register never renews a term on its own: someone records the new term with
   Renew, so values and dates are always confirmed by a person (or an allowed token).
5. **Search is the register's own.** Platform search covers documents and tasks only. The list takes
   `q` over reference, title, party, notes and the linked customer or supplier name (only those the
   caller can read), like CRM leads and customers.

## Module

`contracts` has no dependencies, is enhanced by `customers` and `items`, has `defaultAccess: "none"`
and is on by default (an admin grants it). Its sync entry is an invalidation (`contract`, id and
revision). Contracts are fetched on demand, not in the bootstrap.

| Level  | Can                                                                 |
| ------ | ------------------------------------------------------------------- |
| read   | See the register, a contract, its terms and files                   |
| write  | Create drafts and contracts, edit draft and active terms, add files |
| manage | Renew, terminate and delete                                         |

Personal API tokens can read. `contracts.edit` (create and edit, `write`) and `contracts.manage`
(renew, terminate, delete, `manage`) are token actions, off by default.

## Data

`contracts`: workspace, reference (`CT-` and the last 12 hex digits of the id), title, type (sales,
supply, service, lease, licence, NDA, partnership, other), status, `customer_id`, `supplier_id`,
`party_name` (at least one party), owner, start and end date (end optional: open-ended), auto-renew,
notice period in days (optional), value (`numeric(14,2)`, optional) and currency, notes, `previous_id`
(unique: a term renews once), terminated on/by/reason, renewed at/by, revision, created/updated by
and at, `deleted_at`. The notice deadline is `end_date - notice_period_days`, never stored.

## Behaviour

- **Create** (`POST /contracts`, `commandId` makes it idempotent) as `draft` or `active`. **Edit**
  (`PATCH /contracts/:id`, `expectedRevision`) a draft or active term; a draft can be activated.
  Terminated and renewed terms are read-only.
- **Renew** (`POST /contracts/:id/renew`, manage): an active term (also when expiring or expired)
  gets a successor starting the day after it ends (or a given date), with new end date and optionally
  value and notes; party, owner, type, auto-renew and notice period carry over. Open-ended terms
  can't be renewed (there is nothing to renew).
- **Terminate** (`POST /contracts/:id/terminate`, manage): a draft or active term with a date and
  reason.
- **Delete** (`DELETE /contracts/:id`, manage): soft delete; it leaves the chain and the register.
- **Files**: the `contract` attachment target (documents), locked once the term is terminated or
  renewed.
- **Alerts** (the due sweep), each once per term, to the owner while they can read Contracts, else to
  the module's managers: `contract_notice_due` from 30 days before the notice deadline until it
  passes; `contract_expiring` from 30 days before the end date until it passes; `contract_expired`
  after the end date of a term still active (within the sweep's 14-day look-back).
- **Owner**: a member with Contracts read access.

## Surfaces

- Routes under `/contracts`; rule in `modules/routes.ts`, classification and token-action tests.
- Web: `/contracts` (filters: status, party search, owner, expiring within N days; new contract),
  `/contracts/:id` (details, notice deadline, terms, files; edit, activate, renew, terminate,
  delete). Sidebar area, reserved slug, Caddy route, `/design` entry.
- MCP: `list_contracts` and `get_contract` (resources), `save_contract` (`contracts.edit`),
  `renew_contract` and `terminate_contract` (`contracts.manage`), and the generated
  `list_contracts_record_attachments`. No delete tool.
- Docs: `docs/contracts.md`, modules table and soft dependency table, data model, notifications, MCP,
  README.
