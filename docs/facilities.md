# Facilities and outlets

Facilities provide a register and read-only views of stock on hand and the open production plan by location. A facility can represent a factory, outlet, warehouse or other operating location. **Site programmes** remains the food safety prerequisite programme module.

## Set up the register

1. Open **Facilities** from the workspace menu. The menu appears for owners and admins with Stock or Production access, and for members who can see at least one facility and have access to at least one of those modules.
2. Open **Manage facilities** and add a name and a unique code for each facility. Codes are stored in uppercase.
3. Assign each stock location and production line to one facility. Assignments require management access to the relevant module. Choose **Unassigned** to clear an assignment.
4. Set each member's facility access: **All facilities**, or **Selected facilities** with `full` or `read` on each. Owners and admins always have all facilities. A deactivated member keeps their rows, which apply again on reactivation.

Every workspace has a primary facility. Migration `0163_facility_foundation` creates one coded `MAIN` for each workspace that had none (and new workspaces get one when they're created), and gives every existing member all facilities. A workspace with one facility behaves as it did before. The migration preserves existing operational data. Existing and newly created stock locations and lines start unassigned. An admin can assign all current resources to one facility for a single-site workspace or assign resources individually for a multi-site workspace. Use the assignment lists to find unassigned resources.

## Read the reports

- **Stock on hand** sums live ledger balances by facility and item in the item's base unit. All lot statuses contribute. Unassigned locations are excluded, and a reassignment changes which facility shows the existing balance. This is a current balance report.
- **Production plan** lists planned and in-progress batches over an inclusive date range of up to 90 days. The default range is today through the next 13 days in the workspace's time zone. A plan must have an assigned line. If an output location is set, it must resolve to the same facility. The view summarizes planned output and does not calculate material availability, capacity, readiness or reservation coverage.
- **All facilities** lets owners and admins review the assigned rows together, with the facility shown on every row. The corresponding module's read permission still applies. This view excludes unresolved assignments, so totals can differ from workspace-wide Stock or Production.

## Access boundary

Facility access narrows what a member sees on facility-scoped surfaces: the facility register and reports, and records that a module marks as facility-scoped (none yet). Anyone who can read a workspace module retains that module's workspace-wide visibility and any existing write privileges, including transfers across locations and production transactions that use stock in another facility. Use separate workspaces where users need actual data isolation.

Workspace-wide operational endpoints and linked lookups retain their existing module rules. These include Stock and Production, purchasing and goods-in, demand and material planning, job cards, costing, despatch, trace and recall, and QA. Search, exports, dashboards, automation, and the sync payloads of unscoped modules continue to use workspace and module permissions where they expose operational data. Existing API token, assistant and MCP permissions apply to those surfaces.

The facility register and members' facility access are in bootstrap (`facilities`) and sync (`facility`, `facility_access`, `facility_scope`); assignments and reports are session-only and not registered in search, exports, dashboards, automation or the agent catalogue. Facility reports are fetched on request. There is no facility-scoped transfer, production write, historical assignment, export or offline workflow.

## API and module integration

All routes are under `/v1/workspaces/:slug`. Facility routes are under `/facilities`.

| Method and path                                                     | Purpose                                                                                                                                                                                                    |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /facilities`                                                   | List the facilities the caller can see, with `primaryFacilityId`, `facilityNoun`, `allFacilities`, `canManage` and report capabilities. Each facility carries the caller's `cap` (`full` or `read`)        |
| `GET /facilities/:id`                                               | Read one visible facility. An invisible or unknown ID returns 404                                                                                                                                          |
| `POST /facilities`, `PATCH /facilities/:id`                         | Create or update a facility, for admins. Fields: `name`, `code`, `kind`, `region`, `address`, `phone`, `timeZone`, and `status` (`active` or `archived`) on update. The primary facility can't be archived |
| `PATCH /facilities/settings`                                        | Set `primaryFacilityId` or `facilityNoun`, for admins                                                                                                                                                      |
| `GET /facilities/assignments`                                       | List live stock locations and production lines with their assignment, for admins                                                                                                                           |
| `PUT /facilities/assignments/stock/:id`, `PUT …/production/:id`     | Set or clear `facilityId`                                                                                                                                                                                  |
| `GET /facilities/:scope/stock`, `GET /facilities/:scope/production` | Read a report for one visible facility ID, or `all` for the facilities the caller can see. Each accepts `offset` and returns `nextOffset`. Production also accepts `from` and `to`                         |
| `GET /members/facility-access`                                      | Every member's scope, default facility and facility rows, for admins                                                                                                                                       |
| `GET /members/:userId/facility-access`, `PUT …`                     | Read or replace one member's access: `{ scope: "all" \| "selected", facilities: [{ facilityId, cap }], defaultFacilityId? }`, for admins. Owners and admins return 409 `always_all_facilities`             |

A facility's `timeZone` overrides the workspace time zone for that facility's business dates; null inherits it.

API tokens may carry a `facilities` allowlist (an array of facility IDs, or null for no limit). It can only narrow what the token's owner can see.

Modules declare facility scope per entity in `facilityScope` on their definition (`required`, `optional`, `derived:<anchor>`, `never` or `label`). Scoped changes carry their facility in `sync_changes.facility_id`, and `/sync` drops the rows the caller can't see. A `required` entity, and a `derived` one whose anchor chain ends at a `required` class, must carry one; `never` and `label` entities never do. A `facility_scope` change (a facility archived or restored, or an anchor moved: one change per side) is stamped with the facility it is about, so only that facility's viewers re-bootstrap. A `facility_access` change goes only to the member it is about and to admins, as `module_access` does. Routes are classified by `facilityScopeOfRoute` in `apps/server/src/modules/facility-scope.ts`.

Stock locations and production lines keep their existing identifiers and APIs. The facility assignment tables link to those identifiers. Material conversion and food or retail features can continue using the existing ledger and production services. A material conversion appears in the stock report once it posts ledger movements to assigned locations. Any future facility-level permissions on operational writes must validate every source and destination, and extend to derived reads, sync, exports and agent capabilities.

Migration `0143_facilities` creates the register and assignments. Migration `0163_facility_foundation` adds the facility details, the primary facility, members' facility access and the sync stamp, and replaces the report grants with members' facility scope. Every existing member is `all`, so nobody who held a grant loses access; an admin narrows members afterwards.
