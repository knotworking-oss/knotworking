# Facilities

A facility is a place the workspace works from: a factory, warehouse, outlet, store, kitchen, office or anything else. Every workspace has at least one. A business with one site never needs to think about them: with one facility the switcher, pickers and chips stay hidden and everything works as before.

Facilities do three things:

- **Scope access.** An owner or admin can limit a member to some facilities, with `full` or `read` at each. Records that a module marks as facility-scoped are then invisible to that member at the other facilities, everywhere: lists, reads, sync, search, notifications, attachments and MCP.
- **Filter.** A switcher in the sidebar narrows what a member sees to one or several of the facilities they can see. It's a filter, not a permission.
- **Report.** The facility reports show stock on hand and the open production plan by facility.

**Site programmes** stays the food safety prerequisite programme module; it isn't the facility register.

Facility scope narrows; it never isolates. Shared master data (items, recipes, customers, suppliers) stays workspace-wide, and modules that don't declare scoped records keep their workspace-wide visibility. Use separate workspaces when people need real data isolation. The design and the phase plan are in [plans/multi-site.md](plans/multi-site.md).

Full staff profiles, job role assignments and training records follow the person’s home facility. Profiles with no home facility are shared. A shift or clock-in at another facility can make the person visible on that register without sharing their full profile. Job role definitions and training courses are shared across the workspace.

## The register

Open **Facilities** from the workspace menu, then **Manage facilities** (owners and admins). Each facility has:

| Field     | Meaning                                                                                                                                                                                                |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Code      | Short and unique, stored in uppercase (`LEEDS`). The switcher's `?facility=` links and MCP's `facility` parameter use it                                                                               |
| Name      | What people read                                                                                                                                                                                       |
| Kind      | `factory`, `warehouse`, `outlet`, `store`, `kitchen`, `office` or `other`. Used for icons and defaults only, never for access                                                                          |
| Region    | Optional. The switcher and the access editor group facilities by it                                                                                                                                    |
| Address   | Optional, plain text                                                                                                                                                                                   |
| Phone     | Optional                                                                                                                                                                                               |
| Time zone | Optional IANA zone. Empty means the workspace's. The field appears once the workspace has two facilities (or the facility already has a zone). See [Time zones](#time-zones)                           |
| Status    | **Active** or **Archived**. An archived facility accepts no new records, keeps its history readable, and leaves the switcher and pickers. Restore it from the same page. The primary can't be archived |

The same page sets the **primary facility** (where single-site data lives; migration `0163_facility_foundation` created one coded `MAIN` for every workspace, and new workspaces get one) and the **facility noun**: what the workspace calls a facility in the UI, from a fixed list (Facility, Site, Outlet, Store, Branch, Kitchen, Factory). Code, the API and MCP always say `facility`.

**Assignments.** Every stock location and every production line belongs to one facility. Settings → Facilities → Assignments lists locations and lines assigned to the primary facility during the upgrade of a multi-facility workspace. Confirm the assignment or choose another active facility. Moving a location moves its balances and history together. Moving a line moves its batches and their records with it. Editing either requires the module’s `manage` level.

## Who sees which facility

Under **Settings → Members → Facility access** (owners and admins; shown once the workspace has two facilities, or anyone is already restricted) each member is either:

- **All facilities**: every facility, including ones added later. Owners and admins are always this; their row can't be edited.
- **Selected facilities**: only the facilities ticked, each with a cap. `full` keeps the member's module level there. `read` caps it at read: they can see the facility's records but not change them (`403 facility_read_only`).

The editor groups facilities by region with a "Select all in region" shortcut, and sets the member's **default facility**, where their switcher starts. A member without access to their default facility starts at "All".

Module access still decides everything else: facility scope only narrows. The level a member has on a record is the smaller of their module level and their cap at the record's facility (`effectiveFacilityLevel` in core).

**New guests start with no facilities** (`selected`, none ticked), so they see no facility-scoped records until an admin grants some; the invite dialog says so once the workspace has two facilities. Members and admins start with all facilities. Migration `0163` gave every existing member all facilities, so nobody lost access; an admin narrows afterwards.

A deactivated member keeps their facility rows, which apply again on reactivation.

**API tokens** can carry a facility allowlist (Settings → API tokens, on create or with **Facilities** on a token). It can only narrow: at each request the token sees the facilities that are both on its list and visible to its owner now, so a token never reaches further than its owner, even if the owner loses a facility later. The settings page offers only the facilities the creator can see. A limited token can always be reset to every facility, even once only one is left, and an archived facility still on its list shows ticked so it can be taken off (it can't be newly added).

## The switcher

The switcher sits in the sidebar under the area switcher. It's hidden unless the member can see two or more active facilities. It offers **All facilities**, each visible facility grouped by region, and **Several…** (a checklist). The choice is remembered per member, workspace and device (local storage), and starts from the member's default facility.

It filters the member's snapshot in the browser: nothing is fetched, so switching is instant and works offline, and it can never show more than the server sent. A page's `?facility=` (one code, several comma-separated, or `all`) wins over the remembered choice, and the switcher, the sidebar and list pages all follow it; choosing in the switcher on such a page rewrites the link, so it can be shared. A link naming a facility the reader can't see (or one that doesn't exist) is ignored, and nothing on the page names it.

- **Scoped records** at a facility outside the selection are hidden. Records at a facility the member can't see are never in the snapshot in the first place.
- **Labels** (teams, see below) filter but never restrict: a team labelled with another facility is hidden by the switcher but stays reachable, and the team you're in always shows.
- **Group records** (an `optional` class with no facility) always show.

Records show their facility as a chip, coloured from the facility, while the switcher is on **All** or several. Create forms show a facility picker only when the member can see more than one active facility; optional classes offer "Group (all facilities)". Both components (`FacilityChip`, `FacilityPicker` in `apps/web/src/components/facilities.tsx`) are on `/design`.

`useWorkspace()` exposes `facilities`, `facilityAccess`, `defaultFacilityId`, `facilityNoun` and `canInFacility(moduleId, level, facilityId)`, the client-side mirror of the server's check. A member's own access change (or an archived facility) redraws open pages without a reload.

## Team labels

A team can carry an optional facility label (team settings, or the new-team dialog). It's a `label` class: it filters the team list and the sidebar by the switcher, shows as a chip, and restricts nothing. A member restricted to Leeds still sees a team labelled York and its tasks, but as an unlabelled team: a facility id the viewer can't see never leaves the server (the bootstrap, `/sync` and `GET /facilities` send the team's `facilityId`, and the workspace's `primaryFacilityId`, as null), so the switcher lists it whatever is selected and nothing hints that York exists. Choosing an archived facility for a team is refused (`409 facility_archived`); a team already labelled with one keeps it.

## Time zones

A facility's `timeZone` overrides the workspace zone for that facility's business dates; null follows the workspace. `facilityTimeZone(facility, workspaceZone)` in core resolves it (an invalid stored value falls back too).

Kitchen days, checklist due dates, testing dates and site-specific defence checks use the facility zone. Group records use the workspace zone. Two outlets can have different local business dates at the same instant.

## Food safety and site operations

- An area belongs to one facility. Equipment in an area follows that area. Maintenance history and permits follow the asset. Equipment outside an area can be shared.
- Moving an area also moves its subareas, pest devices, glass items, storage units and checklist templates. Existing checks, visits and readings keep the outlet where they were recorded.
- A shared checklist has a separate due date and completion history at each active facility. A shared HACCP plan can cover several outlets. Each outlet records monitoring and signs off its own day. Kitchen diaries are separate by facility and date.
- A sampling point belongs to one facility. A sample from a point inherits its facility. For a stock lot, choose the sampling facility when logging the sample. Laboratories and sampling plans are shared. The sample list, trends and analyte names use only visible samples.
- Food defence assessments, controls and exercises can be shared or assigned to one facility. A control's checks follow that control. An assessment can refer to shared controls and controls at its own facility.
- The **Served at** field on a menu labels the outlets that serve it. The allergen matrix stays shared. Editors see only outlet names they can access, and editing those labels preserves assignments at other outlets.

## Read the reports

- **Stock on hand** sums live ledger balances by facility and item in the item's base unit. All lot statuses contribute. A reassignment changes which facility shows the existing balance. This is a current balance report.
- **Production plan** lists planned and in-progress batches at the facility over an inclusive date range of up to 90 days. The default range is today through the next 13 days in the workspace's time zone. A batch is at its line's facility, or, on no line, at its output location's (or where it was planned). The view summarizes planned output and does not calculate material availability, capacity, readiness or reservation coverage.
- **All facilities** puts the facilities the caller can see together, with the facility on every row. The module's read permission still applies.

## For module authors

Every module declares the facility scope of each sync entity in `facilityScope` on its definition. See [Facility scope](modules.md#facility-scope) in the module guide (contract item 11). In short:

| Class              | Meaning                                                                              |
| ------------------ | ------------------------------------------------------------------------------------ |
| `required`         | Every row belongs to one facility                                                    |
| `optional`         | A row belongs to one facility or to the group (null)                                 |
| `derived:<anchor>` | The row's facility is its anchor's (a lot's location, a check's area)                |
| `never`            | Workspace-wide master data                                                           |
| `label`            | A facility for filtering only; never restricts and never stamps sync changes (teams) |

Stock locations are required anchors. Balances and movements follow the location. A lot is shared and may hold stock at several facilities. Its balance, movement history and pick suggestions are filtered to visible locations. Posting a transfer needs write access at both ends. Stock movements in BI can be grouped by facility.

Production lines and batches are required anchors. A batch is at its line's facility; a batch on no line is at its output location's facility, or where the caller planned it (`facilityId`, else their default or only writable facility). Line set-up (rates, shifts, changeovers) and downtime follow the line; consumption and output records, reservations, rejects, labour and packing follow the batch. Days off and devices on a line follow it; those on no line are group records that only all-facilities members change. Lists, the schedule, readiness, picks, performance, the bootstrap and `/sync` show only visible facilities, and a batch or line at an invisible facility is 404. Writes need write access at the batch's or line's facility. Pointing a batch at a line or output location, consuming from a location, or posting output to one needs write access at that facility too, so consuming stock held at another facility needs write access at both. Production batches in BI can be grouped by facility, and the OEE metric covers visible lines. Lot trace, recall and impact routes stay `all_facilities`.

Purchase orders are required anchors and supplier invoices are optional anchors (with null invoices restricted to all-facilities access). An order delivers to its delivery location's facility, or where the caller raised it (`facilityId`, else their default or only writable facility); its lines, receipts, and email log follow it. A supplier invoice belongs to the facility of the purchase orders it matches (all matched orders must be at one facility), or an explicitly chosen facility for a site charge-only invoice; unmatched invoices and legacy multi-facility invoices carry a null facility and are visible only with all-facilities access. Invoice lines and credit notes follow the invoice. Lists, suggestions, supplier performance, material planning purchase supply, accounting invoice preparation, attachments (including signed download links), approval notifications (inbox and email delivery), lot costing, and `/sync` show only visible facilities, and invisible records answer 404. Writes need write access at the record's facility (and at the receiving location's facility when receiving stock, including commandId replays); workspace-wide purchasing and invoice settings require all-facilities access. Supplier price lists stay workspace-wide. Purchase orders and purchase invoices in BI can be grouped by facility, and the `supplier_otif` metric covers visible orders.

Work centres belong to one facility. Create or move them from **Routings → Work centres**. Moving one requires write access at both facilities and no open cards assigned to it. Centres marked **Review facility** were assigned to the workspace primary during migration. Choose or confirm their facility to clear the flag.

Routings and their versions are shared across the workspace. Changing them requires all-facilities access along with the relevant Routings permission. An operation's preferred work centre and estimate are shown only to members who can see that centre. Job cards follow their production batch, including time, quantities, exceptions and operation costing. Choose an active centre at the batch's facility for each operation when making cards. A local, active routing preference is selected by default. Pending cards can switch to another local centre. Posting or reversing stock also requires write access at its location's facility. Existing cards keep their recorded cost even if their old centre is now at another facility. Moving a production line to another facility requires closing its open cards first.

Work centre lists, job card lists and the work-centre schedule accept the switcher's facility filter. Opening a job card or work centre at an invisible facility returns 404. Automatic schedule plans check every proposed card's facility before applying.

Despatches carry their ship-from facility (`despatches.facility_id`, required). Every line's stock location must belong to the despatch's facility; drafts, allocations, packing, load checks, confirmation, voiding, delivery proofs and customer returns check facility access under the workspace lock (including `commandId` replays). Moving a stock location is refused while a draft despatch picks from it; after confirmation, hidden despatch and return references are redacted from stock movement and return-lot views. Sales fulfilments, despatch-sourced customer invoices and order-status customer links respect despatch facility visibility, and the delivery note prints the ship-from facility's address. Return receipts follow their receiving location. Drafts can move between facilities before operations have been recorded. Distribution impact, lot recipients and quality incidents require all-facilities access.

Demand lines may carry an optional facility label (`demand_lines.facility_id`, `label`). Existing unlabelled demand stays valid, and labels never restrict row visibility or stamp `/sync`; invisible facility ids are hidden as `null` in demand responses and `/sync` (the same convention as team labels). Selecting facilities in the switcher or passing `facilityIds` filters demand lines, summary, forecast, coverage, capacity, material planning, production plan-from-demand, material requirements and purchase suggestions without ever widening access to stock, batches or purchasing.

Waste, till sales (`pos_import`) and retail stock counts carry a required facility on `retail_records` (`facility_id`). When a stock location is chosen, the record belongs to the location's facility (and any explicit `facilityId` must match it); without a location (log-only waste or till sales with Stock disabled), the record uses the chosen `facilityId` or defaults to the caller's default or only writable facility. History lists accept `facilityIds` without widening beyond the caller's visible facilities, previews and applies check write access and active status (including `commandId` replays and location moves between preview and apply), reversals require write access at both the record's facility and its stock location's current facility, and cross-facility retail references are redacted in stock movement and retail history views after a location moves. Legacy location-less records defaulted to the primary facility during the `0170` upgrade of a multi-site workspace (`facility_defaulted = true`) remain visible and reversible only with all-facilities access. Till-import deduplication keys (`retail_sale_keys`) remain workspace-wide by `(source, external_id)`, so multi-site workspaces should use distinct source names per till.

## API

All routes are under `/v1/workspaces/:slug`.

| Method and path                                                     | Purpose                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /facilities`                                                   | The facilities the caller can see, each with their `cap` (`full` or `read`), plus `primaryFacilityId` (null when the caller can't see it), `facilityNoun`, `defaultFacilityId` (the caller's, while visible), `allFacilities`, `canManage` and report capabilities |
| `GET /facilities/:id`                                               | One visible facility. An invisible or unknown id is 404                                                                                                                                                                                                            |
| `POST /facilities`, `PATCH /facilities/:id`                         | Create or update a facility (admins): `name`, `code`, `kind`, `region`, `address`, `phone`, `timeZone`, and `status` on update. The primary can't be archived                                                                                                      |
| `PATCH /facilities/settings`                                        | Set `primaryFacilityId` or `facilityNoun` (admins)                                                                                                                                                                                                                 |
| `GET /facilities/assignments`                                       | Live stock locations and production lines with their assignment (admins)                                                                                                                                                                                           |
| `PUT /facilities/assignments/stock/:id`, `PUT …/production/:id`     | Set the stock location's or production line's facility (an active facility; null is refused)                                                                                                                                                                       |
| `GET /facilities/:scope/stock`, `GET /facilities/:scope/production` | A report for one visible facility id, or `all`. Each takes `offset` and returns `nextOffset`; production also takes `from` and `to`                                                                                                                                |
| `GET /members/facility-access`                                      | Every member's scope, default facility and facility rows (admins)                                                                                                                                                                                                  |
| `GET /members/:userId/facility-access`, `PUT …`                     | Read or replace one member's access: `{ scope: "all" \| "selected", facilities: [{ facilityId, cap }], defaultFacilityId? }` (admins). Owners and admins answer 409 `always_all_facilities`                                                                        |
| `POST /v1/me/api-tokens`, `PATCH /v1/me/api-tokens/:id`             | `facilities`: an array of facility ids, or null for no limit                                                                                                                                                                                                       |
| `POST /teams`, `PATCH /teams/:id`                                   | `facilityId`: the team's facility label, or null to clear it                                                                                                                                                                                                       |

The bootstrap carries `facilities` (the visible ones, archived included, each with `cap`) and `viewerFacilities: { all, defaultFacilityId }`. Sync carries `facility`, `facility_access` (to the member it's about and to admins) and `facility_scope` changes; see [Sync](architecture.md#facility-scope-in-sync).

MCP offers `list_facilities` and `get_facility`, lists the visible facilities in `get_workspace_overview`, and resolves the `facility` parameter by code; see [mcp.md](mcp.md#4-tools).

## Migrations

`0143_facilities` created the register and assignments. `0163_facility_foundation` added the facility details, the primary facility, members' facility scope and the sync stamp (`sync_changes.facility_id`), and replaced the old report grants with members' facility scope. Phase 1 part B adds no migration: the team label column came with `0163`.

`0164_stock_location_facilities` carries existing assignments onto locations and defaults the rest to the workspace primary. The migration leaves movements and balances in place. The previous assignment table stays mirrored for the transition release.

`0165_production_line_facilities` does the same for production lines (`production_lines.facility_id`, with `facility_defaulted` flagging lines defaulted to the primary in a workspace with other facilities) and stamps every batch with `production_batches.facility_id`: its line's facility, else its output location's, else the primary. Triggers default new lines and batches the same way and move a line's batches when the line moves. `facility_production_lines` stays mirrored for the transition release.

`0166_purchasing_facilities` adds `facility_id` and `facility_defaulted` to `purchase_orders` (NOT NULL, backfilled from the delivery location else the workspace primary, with an insert trigger) and `purchase_invoices` (nullable, reconciled across version families from matched orders so unmatched and legacy multi-facility invoices remain null / all-facilities-only), and backfills `facility_id` on historical purchasing attachment sync changes and PO approval notifications.

`0167_routing_work_centre_facilities` assigns a work centre to the batch facility if its non-cancelled, non-deleted job cards on live batches all agree. With conflicting or no evidence it uses the workspace primary and flags the centre for review in multi-site workspaces. A database trigger defaults omitted facilities on new centres to the primary. Historical work centre and job card sync changes are stamped with their centre or batch facility, respectively.

`0168_despatch_facilities` adds `facility_id` (NOT NULL) and `facility_defaulted` to `despatches`, backfilling from `despatch_lines` -> `stock_locations` when all lines agree on one facility and defaulting empty or legacy multi-site despatches to the workspace primary. In multi-site workspaces, those defaulted records require all-facilities access. The migration backfills historical `despatch` sync stamps for records with a known facility, and adding a `BEFORE INSERT` primary-facility default trigger.

`0169_demand_facility_labels` adds nullable `facility_id` (composite workspace FK) to `demand_lines` and `demand_history`, extending `demand_lines_key` to include `coalesce(facility_id, '00000000-0000-0000-0000-000000000000'::uuid)` so products can carry per-facility and unlabelled demand side by side. Existing rows remain `null` and valid, and `sync_changes` remains unstamped.

`0170_retail_record_facilities` adds `facility_id` (NOT NULL, composite workspace FK) and `facility_defaulted` to `retail_records`, backfilling from `review->>'locationId'`, else the first linked stock movement's location, else the workspace primary (flagging `facility_defaulted = true` in multi-facility workspaces, where those defaulted rows require all-facilities access), with a `BEFORE INSERT` trigger defaulting an omitted facility to the workspace primary.

`0171_assets_hse_facilities` assigns existing areas to the primary facility, follows parent areas for equipment, and adds optional facility references to HSE registers and incidents.

`0172_food_safety_facilities` adds facilities to HACCP monitoring, site programmes, checklists and kitchen records. Each kitchen day is unique within a facility. A plan can have a separate sign-off for each facility on the same day.

`0173_testing_defence_menu_facilities` assigns existing sampling points and samples to the workspace primary. Existing defence records remain shared. The new `menu_facilities` table starts empty. Its foreign keys enforce that a menu and each linked outlet belong to the same workspace.
