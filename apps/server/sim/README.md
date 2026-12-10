# Simulation and audit harness

End-to-end "year in the life" tests for a food manufacturer. They drive the real API in-process (no
browser, no network) with a faked clock, so a year of business dates runs in 30 to 45 minutes. Nothing
here runs under `pnpm test`; run it on purpose, from `apps/server`:

```bash
# Full year: 20 people, purchasing to despatch, HACCP, quality, training, mid-year events, then probes.
SIM_WEEKS=52 SIM_SEED=1 npx vitest run -c sim/vitest.sim.config.ts sim/full.sim.ts

# Every registered route: unauthenticated, cross-tenant, guest and ungranted-member access, and 500s.
npx vitest run -c sim/vitest.sim.config.ts sim/routes.sim.ts

# Authorization and session probes on a populated workspace (roles, invitations, sync leakage, CSRF).
npx vitest run -c sim/vitest.sim.config.ts sim/authz.sim.ts

# Short run followed by the adversarial probes only.
SIM_WEEKS=3 npx vitest run -c sim/vitest.sim.config.ts sim/probes.sim.ts
```

By default each run uses in-memory PGlite. Set `SIM_PG_URL=postgres://user:pass@host:5432/db` to run on
a real, **empty** Postgres database instead (it migrates and seeds it, so recreate it between runs).
Only real Postgres can show lock races that PGlite's single connection hides.

`SIM_SEED` makes a run repeatable. `SIM_END` sets the last simulated day (default 2026-11-13); the run
starts `SIM_WEEKS` weeks before it. Results and four-week checkpoints are written to `sim/out/`
(ignored by git). The full simulation fails if a data invariant breaks or an API call returns a
server error. Check the report for scenario and status findings as well.

## Large-ledger scale test (real Postgres only)

`sim/scale/` loads millions of synthetic stock movements into a Postgres database and times the real API
on top of them. It needs its own empty database (`simbig` below), and about 1 GB of disk per million movements.

```bash
createdb simbig
SIM_PG_URL=postgres://user:pass@localhost:5432/simbig npx vitest run -c sim/vitest.sim.config.ts sim/scale/base.sim.ts
sim/scale/run-tiers.sh   # measures 1M, then loads and measures about 4M and 12M movements
```

`base.sim.ts` builds the real people, master data and a fortnight of activity and writes ids to
`sim/out/scale-base.json`. `load.sh <lots> <tag>` bulk-inserts lots, four movements per lot and the matching
sync-log rows with SQL. `measure.sim.ts` (set `TIER`) times every read route with no path parameters,
targeted ledger reads, single writes, 20 concurrent writers, 30 concurrent readers, and readers mixed with
writers. Tune Postgres first (shared_buffers, work_mem) and run `analyze` after each load.

## Planner startup at scale

`sim/scale/planner-bootstrap.sim.ts` measures the browser's windowed bootstrap (`GET /bootstrap?taskWindow=recent`)
on the demo workspace, then after adding a realistic open set (1,500 open tasks and 600 closed inside the 30-day
window), then after adding 50,000 tasks closed between 31 days and three years ago. For each step it reports the
task count, payload bytes (raw and gzipped) and the median, fastest and slowest server time over seven requests
after a warm-up, and times the two queries that read the tasks table (the windowed task list and the
`closedWindow` counts) on their own. It times uncached Tasks BI queries for recent completion trends with
a custom measure, delivery time across all completions, and open work by project. Seeded tasks mix recorded
start transitions with legacy rows. It also times the full-replica bootstrap once the history is in. It fails if the history changes
which tasks the windowed snapshot holds or grows it by more than 2 KB, and writes `sim/out/planner-bootstrap.json`.
Times are the server's: the in-process request plus reading the body, without network or browser parsing.

```bash
# In-memory PGlite: under a minute and about 1.4 GB of memory. On a shared machine, take the heavy-command lock.
flock /mnt/wdblack/server-migration/src/.knotworking-heavy.lock \
  npx vitest run -c sim/vitest.sim.config.ts sim/scale/planner-bootstrap.sim.ts

# A representative deployment: an empty, tuned Postgres database and larger sizes.
createdb simplanner
SIM_PG_URL=postgres://user:pass@localhost:5432/simplanner SIM_PLANNER_CLOSED=250000 SIM_PLANNER_OPEN=5000 \
  npx vitest run -c sim/vitest.sim.config.ts sim/scale/planner-bootstrap.sim.ts
```

`SIM_PLANNER_CLOSED`, `SIM_PLANNER_OPEN`, `SIM_PLANNER_RECENT` and `SIM_PLANNER_RUNS` set the sizes and repetitions.
`SIM_PLANNER_FULL=0` skips the full-replica bootstrap, which serialises every task. Recreate the database between
Postgres runs. PGlite runs in one thread beside the app, so treat its times as relative: compare the steps of one run,
not runs on different machines.

## Multi-site baseline

`sim/scale/multi-site.sim.ts` is the [multi-site plan](../../../docs/plans/multi-site.md)'s Phase 0 scenario. It builds 20
facilities with assigned stock locations and production lines, and 300 members. Half are all-facilities members and half are
site members at one facility each. It adds a ledger spread over the facilities, planned batches and open tasks, and fills the
sync log to 500k rows cloned from a week of real plant and compliance activity. It then times `/sync` pages at five points in
the log, a full replay from cursor 0, both bootstraps (size raw and gzipped) and the facility reports, for an all-facilities
member and a site member. The results go to `sim/out/multi-site-baseline.json`, and the baseline table is in the plan under Phase 0.

```bash
# The plan's size, on in-memory PGlite: about 2.5 minutes and 2.7 GB of memory. On a shared machine, take the heavy-command lock.
flock /mnt/wdblack/server-migration/src/.knotworking-heavy.lock \
  npx vitest run -c sim/vitest.sim.config.ts sim/scale/multi-site.sim.ts

# A smaller tier for a quick check: under a minute and about 1.4 GB.
SIM_MULTISITE_SYNC_ROWS=60000 SIM_MULTISITE_TASKS=600 SIM_MULTISITE_REPLAY=0 \
  npx vitest run -c sim/vitest.sim.config.ts sim/scale/multi-site.sim.ts
```

`SIM_MULTISITE_FACILITIES`, `SIM_MULTISITE_MEMBERS`, `SIM_MULTISITE_SYNC_ROWS`, `SIM_MULTISITE_TASKS`, `SIM_MULTISITE_DAYS`
and `SIM_MULTISITE_RUNS` set the sizes and repetitions. `SIM_MULTISITE_REPLAY=0` skips the full replay, and
`SIM_MULTISITE_TIER` labels the results. `SIM_PG_URL` runs it on an empty Postgres database, as with the other sims.
Compare runs of the same tier on the same machine.

`multi-site-scenario.ts` holds the scenario as data: which members are restricted and to which facility, the module levels
(every module in the sync mix is readable, hard dependencies included), the sync mix and which entities carry a facility.
It also has the hooks a later phase changes:

- `applyFacilityScope` gives the site members their facility: it makes them `selected` and grants their one facility with `full`.
- `SYNC_FACILITY_COLUMN` names the `sync_changes` column that receives each generated row's facility (`facility_id`), so `/sync` can drop the rows a restricted member can't see.
  Once it's set, the sim expects the restricted member's `/sync` page to hold fewer changes than the all-facilities
  member's; while it's null, the same number.

`/sync` and `/bootstrap` take no facility parameter, now or in Phase 1: the plan's switcher filters the member's whole
scoped snapshot on the client. Generated rows already point their `locationId`, `outputLocationId`, `deliveryLocationId`
and `lineId` at one facility's anchors. Rows of the entities in `FACILITY_STAMPED_ENTITIES` (the plan's Required and
Derived ones) carry that facility. The rest, Never entities such as stock lots and Optional ones generated as group records,
carry none. So a stamped rerun is consistent with the data.

## What it checks

- **Ledger**: the server's stock levels against an independent model kept by the simulation, every
  Friday and at the end; lot balances against movements; no negative stock.
- **Traceability**: backward trace of finished lots against what was consumed; recall impact lists
  every customer who received derived product; order fulfilment against what was despatched.
- **Safety rules**: quarantined and use-by-expired lots cannot be consumed or despatched; concurrent
  consumption cannot overdraw; replayed commands act once; deletes on records with history are
  refused; a deactivated person loses access at once; cleaning needs a second person to verify.
- **Food safety**: the server's verdict on each CCP reading matches the critical limit.
- **Scale**: timing and size of the main reads at one year of data, and a full sync-log replay.
- **Security**: see `routes.sim.ts` and `authz.sim.ts`.

Anything unexpected is recorded as a finding (collapsed by kind, with a count). Server errors (5xx)
always are. Most early findings were mistakes in the harness itself, so read the detail before
assuming a product bug.

## Known limits

- The plant is simplistic: purchasing is reactive, so a seed can run short of ingredients and cancel
  many batches. That is realistic enough for ledger checks, not for operational planning.
- Business dates are backdated and the application clock is faked, but database `now()` defaults use
  the real time, so `createdAt` and `updatedAt` do not follow the simulated dates.
- Not covered: attendance kiosks, workforce rota and payroll, accounting and costing exports, SOP and
  document review cycles, the assistant, the calendar, backup and restore, and the web UI.
