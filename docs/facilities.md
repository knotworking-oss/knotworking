# Facilities and outlets

Facilities provide a register and read-only views of stock on hand and the open production plan by location. A facility can represent a factory, outlet, warehouse or other operating location. **Site programmes** remains the food safety prerequisite programme module.

## Set up the register

1. Open **Facilities** from the workspace menu. The menu appears for owners and admins with Stock or Production access, and for members who have a facility report grant and access to at least one of those modules.
2. Open **Manage facilities** and add a name and a unique code for each facility. Codes are stored in uppercase.
3. Assign each stock location and production line to one facility. Assignments require management access to the relevant module. Choose **Unassigned** to clear an assignment.
4. Select a facility under **Manage facilities** to grant or revoke report access for individual workspace members. A grant requires an active workspace membership and the corresponding module's read permission at request time. Deactivating a member suspends existing grants. Reactivation restores any grants that were kept.

The migration creates an empty register and preserves existing operational data. Existing and newly created stock locations and lines start unassigned. An admin can assign all current resources to one facility for a single-site workspace or assign resources individually for a multi-site workspace. Use the assignment lists to find unassigned resources.

## Read the reports

- **Stock on hand** sums live ledger balances by facility and item in the item's base unit. All lot statuses contribute. Unassigned locations are excluded, and a reassignment changes which facility shows the existing balance. This is a current balance report.
- **Production plan** lists planned and in-progress batches over an inclusive date range of up to 90 days. The default range is today through the next 13 days in the workspace's time zone. A plan must have an assigned line. If an output location is set, it must resolve to the same facility. The view summarizes planned output and does not calculate material availability, capacity, readiness or reservation coverage.
- **All facilities** lets owners and admins review the assigned rows together, with the facility shown on every row. The corresponding module's read permission still applies. This view excludes unresolved assignments, so totals can differ from workspace-wide Stock or Production.

## Access boundary

A facility grant authorizes the facility views only. Anyone who can read a workspace module retains that module's workspace-wide visibility and any existing write privileges, including transfers across locations and production transactions that use stock in another facility. Use separate workspaces where users need actual data isolation.

Workspace-wide operational endpoints and linked lookups retain their existing module rules. These include Stock and Production, purchasing and goods-in, demand and material planning, job cards, costing, despatch, trace and recall, and QA. Search, attachments, exports, dashboards, automation, and existing sync payloads continue to use workspace and module permissions where they expose operational data. Existing API token, assistant and MCP permissions apply to those surfaces.

The facility register, grants, assignments and dedicated reports are session-only. Their data is not registered in sync, search, exports, dashboards, automation or the agent catalogue. Facility reports are fetched on request. There is no facility-scoped transfer, production write, historical assignment, export or offline workflow.

## API and module integration

All routes are under `/v1/workspaces/:slug/facilities`.

| Method and path                                                 | Purpose                                                                                                                                        |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                                                         | List visible facilities and report capabilities                                                                                                |
| `POST /`, `PATCH /:id`                                          | Create or update a facility                                                                                                                    |
| `GET /assignments`                                              | List live stock locations and production lines with their assignment, for admins                                                               |
| `PUT /assignments/stock/:id`, `PUT /assignments/production/:id` | Set or clear `facilityId`                                                                                                                      |
| `GET /:id/access`, `PUT /:id/access/:userId`                    | Inspect grants or set `allowed` for a member, for admins                                                                                       |
| `GET /:scope/stock`, `GET /:scope/production`                   | Read a report for one facility ID or admin-only `all`. Each accepts `offset` and returns `nextOffset`. Production also accepts `from` and `to` |

Stock locations and production lines keep their existing identifiers and APIs. The facility assignment tables link to those identifiers. Material conversion and food or retail features can continue using the existing ledger and production services. A material conversion appears in the stock report once it posts ledger movements to assigned locations. Any future facility-level permissions on operational writes must validate every source and destination, and extend to derived reads, sync, exports and agent capabilities.

Migration `0143_facilities` creates the register, assignments and report grants.
