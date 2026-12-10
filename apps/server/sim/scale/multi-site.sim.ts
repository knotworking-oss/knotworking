import { cpus, totalmem } from "node:os";
import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { addDays, moduleIds, moduleOfEntity, newId, type SyncEntityType } from "@knotworking/core";
import {
  accounts,
  facilityProductionLines,
  facilityStockLocations,
  memberModuleAccess,
  users,
  workspaceMembers,
} from "@knotworking/db";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { signIn } from "../../src/test-utils";
import { Compliance } from "../lib/compliance";
import { Plant } from "../lib/plant";
import { makeRng } from "../lib/rng";
import { runDays } from "../lib/run";
import { createMaster, createPeople } from "../lib/setup";
import { World, WS } from "../lib/world";
import {
  applyFacilityScope,
  FACILITY_STAMPED_ENTITIES,
  facilitySpecs,
  MEMBER_ACCESS,
  memberSpecs,
  SYNC_FACILITY_COLUMN,
  SYNC_MIX,
  type MemberSpec,
} from "./multi-site-scenario";

/**
 * Multi-site Phase 0 baseline (docs/plans/multi-site.md, section 8): a workspace with 20
 * facilities, 300 members (half of them site members who will be restricted to one facility in
 * Phase 1), about 500k sync-log rows and the plan's module mix. It times `/sync` pages, the
 * bootstrap and the facility reports for an all-facilities member and a would-be-restricted one,
 * and writes `sim/out/multi-site-baseline.json`. Phase 1 reruns it unchanged apart from the hooks
 * in `multi-site-scenario.ts`, and compares.
 *
 * How it's built: a short run of the real plant and compliance simulation (API calls only) gives
 * real records and real sync payloads for every module it touches, plus a few API calls for
 * site storage, checklists and tasks, which the plant doesn't use. Facilities, their
 * stock locations and production lines and the side-table assignments go through the API too. The
 * bulk is SQL, like `load.sql`: members, a ledger of lots and movements spread over the facilities'
 * locations (with their sync rows), planned batches on every line, tasks for the bootstrap, and
 * sync rows cloned from the real ones of each module in the proportions of `SYNC_MIX`, with their
 * location and line references pointed at one facility's anchors. Rows of the entities in
 * `FACILITY_STAMPED_ENTITIES` carry that facility for the Phase 1 stamp; the rest carry none.
 * Generated rows are inserted shuffled in chunks, so a page holds a realistic mix of entities.
 *
 * Sizes come from the environment (defaults are the plan's size):
 *   SIM_MULTISITE_FACILITIES  facilities (20)
 *   SIM_MULTISITE_MEMBERS     scenario members, besides the plant simulation's 20 people (300)
 *   SIM_MULTISITE_SYNC_ROWS   sync-log rows in total (500000)
 *   SIM_MULTISITE_TASKS       open tasks across the facility teams (3000)
 *   SIM_MULTISITE_DAYS        days of real plant activity before the bulk load (7)
 *   SIM_MULTISITE_RUNS        timed requests per measurement, after one warm-up (7)
 *   SIM_MULTISITE_REPLAY=0    skip the full sync replay from cursor 0
 *   SIM_MULTISITE_TIER        label written to the results (default: derived from the sizes)
 */
const FACILITIES = Number(process.env.SIM_MULTISITE_FACILITIES ?? 20);
const MEMBERS = Number(process.env.SIM_MULTISITE_MEMBERS ?? 300);
const SYNC_ROWS = Number(process.env.SIM_MULTISITE_SYNC_ROWS ?? 500_000);
const TASKS = Number(process.env.SIM_MULTISITE_TASKS ?? 3_000);
const DAYS = Number(process.env.SIM_MULTISITE_DAYS ?? 7);
const RUNS = Number(process.env.SIM_MULTISITE_RUNS ?? 7);
const REPLAY = process.env.SIM_MULTISITE_REPLAY !== "0";
const TIER = process.env.SIM_MULTISITE_TIER ?? `${FACILITIES}f-${MEMBERS}m-${Math.round(SYNC_ROWS / 1000)}k`;

/** Stock locations and production lines created per facility. */
const LOCATIONS_PER_FACILITY = 3;
const LINES_PER_FACILITY = 2;
/** Generated sync rows per shuffled chunk. Bounds the temporary tables' memory. */
const CHUNK = 50_000;
/** Real sync rows sampled per bucket, in proportion to how often the activity wrote each entity. */
const TEMPLATES_PER_BUCKET = 500;
/** The `/sync` page size the web client asks for (the route's default). */
const PAGE = 500;
const END = "2026-11-13";

type Stats = { medianMs: number; minMs: number; maxMs: number };
type Measurement = Stats & {
  viewer: string;
  what: string;
  path: string;
  bytes: number;
  gzipBytes: number;
  /** Changes on a sync page, rows in a report, tasks in a bootstrap. */
  items: number;
  /** Bootstrap only: raw bytes of each top-level collection, largest first. */
  collections?: Record<string, number>;
};

const rowsOf = <T>(result: unknown): T[] =>
  (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[];
const uuidArray = (ids: string[]) => sql`${`{${ids.join(",")}}`}::uuid[]`;
const round = (value: number) => Math.round(value * 10) / 10;
const stats = (times: number[]): Stats => {
  const sorted = [...times].sort((a, b) => a - b);
  return {
    medianMs: round(sorted[Math.floor(sorted.length / 2)]!),
    minMs: round(sorted[0]!),
    maxMs: round(sorted.at(-1)!),
  };
};

describe("multi-site baseline", () => {
  const w = new World();
  const facilities = facilitySpecs(FACILITIES);
  const members = memberSpecs(MEMBERS, FACILITIES);
  const facilityIds: string[] = [];
  /** Index `f * LOCATIONS_PER_FACILITY + n` is location `n` of facility `f`; the same for lines. */
  const locationIds: string[] = [];
  const lineIds: string[] = [];
  const memberUsers: (MemberSpec & { userId: string })[] = [];
  const results: Measurement[] = [];
  const replays: object[] = [];
  const seeding: Record<string, unknown> = {};
  let workspaceId = "";
  let peakRssMb = 0;
  const sampleRss = () => (peakRssMb = Math.max(peakRssMb, Math.round(process.memoryUsage().rss / 2 ** 20)));

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${addDays(END, -DAYS)}T06:00:00Z`));
    await w.boot();
  }, 300_000);
  afterAll(() => w.ctx.handle.close());

  const db = () => w.ctx.handle.db;
  const exec = async <T = Record<string, unknown>>(query: SQL) => rowsOf<T>(await db().execute(query));

  /** Real records and sync payloads: people, master data, a few days of plant and compliance. */
  async function realActivity() {
    const rng = makeRng(29);
    const start = addDays(END, -DAYS);
    w.setDay(start);
    await createPeople(w);
    const master = await createMaster(w, rng);
    const plant = new Plant(w, master, rng);
    const comp = new Compliance(w, master, rng);
    await comp.setup(start);
    await plant.raiseOrders(start, 2, 0);
    await plant.goodsIn(start);
    await plant.qaRelease(start);
    await runDays(w, plant, addDays(start, 1), END, comp);
    w.setDay(END, 15);
    const md = w.people.get("md")!;
    workspaceId = (await w.call(md, "GET", "/bootstrap")).body.workspace.id;
    await otherModules(md);
    return master;
  }

  /** A few records in modules the plant doesn't use, so their sync rows can be cloned. */
  async function otherModules(md: NonNullable<ReturnType<World["people"]["get"]>>) {
    const at = (hour: number, minute = 0) =>
      `${END}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00.000Z`;
    const units = [];
    for (const [n, kind] of (["chiller", "freezer", "chiller"] as const).entries()) {
      const r = await w.call(
        md,
        "POST",
        "/site/storage/units",
        {
          name: `Walk-in ${kind} ${n + 1}`,
          kind,
          ...(kind === "freezer" ? { limitMax: -18 } : { limitMax: 5 }),
        },
        [201],
      );
      if (r.body?.id) units.push({ id: r.body.id as string, kind });
    }
    for (const unit of units) {
      for (let n = 0; n < 6; n++) {
        await w.call(
          md,
          "POST",
          "/site/storage/readings",
          {
            unitId: unit.id,
            value: unit.kind === "freezer" ? -21 + (n % 3) : 2 + (n % 3),
            checkedAt: at(7 + n),
          },
          [201],
        );
      }
    }
    const template = await w.call(
      md,
      "POST",
      "/checklists/templates",
      {
        name: "Opening checks",
        frequency: { every: 1, unit: "day" },
        items: [
          { prompt: "Hand-wash basins stocked" },
          { prompt: "Probe thermometer calibrated" },
          { prompt: "Chiller doors sealed" },
        ],
      },
      [201],
    );
    const items: { id: string }[] = template.body?.items ?? [];
    for (let n = 0; n < 6 && items.length; n++) {
      await w.call(
        md,
        "POST",
        "/checklists/checks",
        {
          templateId: template.body.id,
          performedAt: at(6, n * 5),
          results: items.map((item) => ({ itemId: item.id, result: "pass" })),
        },
        [201],
      );
    }
    const boot = (await w.call(md, "GET", "/bootstrap")).body;
    const team = boot.teams[0];
    for (let n = 0; n < 12 && team; n++) {
      await w.call(
        md,
        "POST",
        "/tasks",
        { teamId: team.id, title: `Check the delivery schedule for week ${n + 1}`, priority: n % 4 },
        [201],
      );
    }
  }

  /** Facilities, per-facility locations and lines, and today's side-table assignments, through the API. */
  async function createFacilities(master: Awaited<ReturnType<typeof realActivity>>) {
    const md = w.people.get("md")!;
    for (const facility of facilities) {
      const site = await w.call(
        md,
        "POST",
        "/facilities",
        { code: facility.code, name: facility.name },
        [201],
      );
      facilityIds.push(site.body.id);
      for (const [n, kind] of ["Dry store", "Chiller", "Freezer"]
        .slice(0, LOCATIONS_PER_FACILITY)
        .entries()) {
        const location = await w.call(
          md,
          "POST",
          "/stock/locations",
          { name: `${facility.name} ${kind}`, code: `${facility.code}-${n + 1}` },
          [201],
        );
        locationIds.push(location.body.id);
        await w.call(md, "PUT", `/facilities/assignments/stock/${location.body.id}`, {
          facilityId: site.body.id,
        });
      }
      for (let n = 0; n < LINES_PER_FACILITY; n++) {
        const line = await w.call(
          md,
          "POST",
          "/production/lines",
          { name: `${facility.name} line ${n + 1}`, hoursPerDay: 8 },
          [201],
        );
        lineIds.push(line.body.id);
        await w.call(md, "PUT", `/facilities/assignments/production/${line.body.id}`, {
          facilityId: site.body.id,
        });
      }
    }
    // The plant's own six locations are the first facility's (the original kitchen).
    for (const id of Object.values(master.locations)) {
      await w.call(md, "PUT", `/facilities/assignments/stock/${id}`, { facilityId: facilityIds[0] });
    }
    const assigned = await exec<{ locations: number; lines: number }>(sql`
      select (select count(*)::int from ${facilityStockLocations}) as locations,
             (select count(*)::int from ${facilityProductionLines}) as lines`);
    expect(assigned[0]).toEqual({
      locations: FACILITIES * LOCATIONS_PER_FACILITY + Object.keys(master.locations).length,
      lines: FACILITIES * LINES_PER_FACILITY,
    });
  }

  /** The scenario's members, with the demo owner's password so two of them can sign in. */
  async function createMembers() {
    const [owner] = await db()
      .select({ password: accounts.password })
      .from(accounts)
      .innerJoin(users, eq(users.id, accounts.userId))
      .where(and(eq(users.email, "ada@knotworking.dev"), eq(accounts.providerId, "credential")));
    for (const spec of members) memberUsers.push({ ...spec, userId: newId() });
    const granted = Object.entries(MEMBER_ACCESS).filter(([id]) =>
      (moduleIds as readonly string[]).includes(id),
    );
    for (let at = 0; at < memberUsers.length; at += 100) {
      const batch = memberUsers.slice(at, at + 100);
      await db()
        .insert(users)
        .values(batch.map((m) => ({ id: m.userId, email: m.email, name: m.name, emailVerified: true })));
      await db()
        .insert(accounts)
        .values(
          batch.map((m) => ({
            userId: m.userId,
            providerId: "credential",
            accountId: m.userId,
            password: owner!.password,
          })),
        );
      await db()
        .insert(workspaceMembers)
        .values(
          batch.map((m) => ({
            workspaceId,
            userId: m.userId,
            role: "member" as const,
            title: m.title,
            department: m.scope === "all" ? "Operations" : facilities[m.facilityIndexes[0]!]!.name,
          })),
        );
      await db()
        .insert(memberModuleAccess)
        .values(
          batch.flatMap((m) =>
            granted.map(([moduleId, level]) => ({ workspaceId, userId: m.userId, moduleId, level: level! })),
          ),
        );
    }
    await applyFacilityScope(w.ctx, workspaceId, memberUsers, facilityIds);
  }

  /**
   * A facility's team: its site members, plus the group members who look after it (each group
   * member is in two facility teams, not all of them).
   */
  const inTeam = (m: MemberSpec, facility: number) =>
    m.scope === "selected"
      ? m.facilityIndexes.includes(facility)
      : facility === m.index % FACILITIES || facility === (m.index + 7) % FACILITIES;

  /** One team per facility with its members and a share of the open tasks, for the bootstrap. */
  async function createTeamsAndTasks() {
    const md = w.people.get("md")!;
    const teamIds: string[] = [];
    for (const facility of facilities) {
      const team = await w.call(
        md,
        "POST",
        "/teams",
        {
          key: `S${facility.code}`,
          name: facility.name,
          memberIds: memberUsers.filter((m) => inTeam(m, facility.index)).map((m) => m.userId),
        },
        [201],
      );
      teamIds.push(team.body.id);
    }
    const share = Math.ceil(TASKS / teamIds.length);
    for (const [f, teamId] of teamIds.entries()) {
      const people = memberUsers.filter((m) => inTeam(m, f)).map((m) => m.userId);
      await db().execute(sql`
        insert into tasks (id, workspace_id, team_id, state_id, title, priority, estimate_minutes,
                           assignee_id, due_date, sort_order, created_at, updated_at, started_at, creator_id)
        select gen_random_uuid(), ${workspaceId}, ${teamId}, s.id,
               'Site task ' || ${f}::int || '-' || g || ': ' ||
                 (array['Deep clean the walk-in chiller', 'Replace the probe thermometer batteries',
                        'Review the pest contractor report', 'Book the extraction hood service',
                        'Retrain new starters on allergen handling', 'Count the dry store before the audit'])[1 + g % 6],
               g % 5, case when g % 3 = 0 then 30 * (1 + g % 8) end,
               (${uuidArray(people)})[1 + (g * 7) % ${people.length}::int],
               (current_date + ((g % 60) - 20))::date, 'a' || lpad(g::text, 8, '0'),
               now() - ((g % 40) || ' days')::interval, now() - ((g % 20) || ' days')::interval,
               case when s.type = 'started' then now() - ((g % 10) || ' days')::interval end,
               ${people[0]}::uuid
        from generate_series(1, ${share}::int) g
        cross join lateral (
          select id, type from workflow_states
          where team_id = ${teamId} and deleted_at is null and type in ('backlog', 'unstarted', 'started')
          order by sort_order offset g % 3 limit 1
        ) s`);
    }
    await db().execute(sql`analyze tasks`);
  }

  /** Planned batches on every line for the next fortnight, cloned from a real batch. */
  async function planBatches() {
    const [template] = await exec<{ id: string }>(
      sql`select id from production_batches where workspace_id = ${workspaceId} order by planned_on desc limit 1`,
    );
    if (!template) return 0;
    await db().execute(sql`
      insert into production_batches
      select (jsonb_populate_record(null::production_batches, to_jsonb(b) || jsonb_build_object(
        'id', gen_random_uuid(),
        'batch_code', 'MS-' || l.n || '-' || d || '-' || k,
        'line_id', l.id,
        'sequence', k,
        'planned_on', (${END}::date + d),
        'output_location_id', (${uuidArray(locationIds)})[1 + ((l.n - 1) / ${LINES_PER_FACILITY}::int) * ${LOCATIONS_PER_FACILITY}::int],
        'status', 'planned', 'started_at', null, 'started_by', null, 'completed_at', null,
        'completed_by', null, 'completion_note', null, 'cancelled_at', null, 'cancelled_by', null,
        'cancel_reason', null))).*
      from production_batches b
      cross join unnest(${uuidArray(lineIds)}) with ordinality as l(id, n)
      cross join generate_series(0, 13) d
      cross join generate_series(1, 2) k
      where b.id = ${template.id}`);
    return lineIds.length * 14 * 2;
  }

  /**
   * Real sync rows to clone, grouped by owning module into `SYNC_MIX` buckets. Sampled from the
   * plant and compliance activity only (up to `activityCursor`), so the scenario's own setup
   * (facility teams, lines, locations, access) isn't multiplied.
   */
  async function loadTemplates(activityCursor: string) {
    await db().execute(
      sql`create temp table ms_tpl (bucket text, n int, entity text, action text, data jsonb)`,
    );
    const entities = await exec<{ entity: string; count: number }>(sql`
      select entity, count(*)::int as count from sync_changes
      where workspace_id = ${workspaceId} and id <= ${activityCursor}::bigint group by entity`);
    const buckets = new Map<string, string[]>();
    for (const { entity } of entities) {
      const owner = moduleOfEntity(entity as SyncEntityType) ?? "other";
      const bucket = owner in SYNC_MIX ? owner : "other";
      buckets.set(bucket, [...(buckets.get(bucket) ?? []), entity]);
    }
    for (const [bucket, list] of buckets) {
      await db().execute(sql`
        insert into ms_tpl (bucket, n, entity, action, data)
        select ${bucket}, (row_number() over () - 1)::int, entity, action, data
        from (select entity, action, data from sync_changes
              where workspace_id = ${workspaceId} and id <= ${activityCursor}::bigint
                and entity = any(${`{${list.join(",")}}`}::text[])
              order by random() limit ${TEMPLATES_PER_BUCKET}) t`);
    }
    return {
      entities: entities.length,
      entitiesPerBucket: Object.fromEntries([...buckets].map(([b, l]) => [b, l])),
    };
  }

  /**
   * One shuffled chunk: `lots` ledger lots (four movements each, plus their sync rows) and cloned
   * rows for every other bucket, then into `sync_changes` in random order.
   */
  async function loadChunk(
    chunk: number,
    rows: number,
    shares: Record<string, number>,
    master: { ingredients: string[]; products: string[]; suppliers: string[] },
    actors: string[],
  ) {
    const tag = sql`${`MS${chunk}`}::text`;
    const locs = uuidArray(locationIds);
    const facs = uuidArray(facilityIds);
    const pickFacility = sql`floor(random() * ${FACILITIES}::int)::int`;
    await db().execute(sql`
      create temp table ms_chunk (entity text, entity_id uuid, action text, data jsonb, actor_id uuid, facility_id uuid, k double precision)`);
    const lots = Math.round((rows * shares.stock!) / 5);
    if (lots > 0) {
      await db().execute(sql`
        create temp table ms_gen as
        select gen_random_uuid() as lot_id, g, f, random() < 0.03 as live, random() < 0.7 as is_ing,
               (${locs})[1 + f * ${LOCATIONS_PER_FACILITY}::int + floor(random() * ${LOCATIONS_PER_FACILITY}::int)::int] as loc_id,
               (${uuidArray(master.suppliers)})[1 + floor(random() * ${master.suppliers.length}::int)::int] as sup_id,
               random() as r_item, random() as r_f, random() as r_status, random() as r_date, random() as r_life,
               3 * (1 + floor(random() * 33333)) as q
        from (select g, ${pickFacility} as f from generate_series(1, ${lots}::int) g) s`);
      await db().execute(sql`
        alter table ms_gen add column item_id uuid, add column received date, add column expires date,
                           add column status text, add column cons numeric`);
      await db().execute(sql`
        update ms_gen set
          item_id = case when is_ing then (${uuidArray(master.ingredients)})[1 + floor(r_item * ${master.ingredients.length}::int)::int]
                         else (${uuidArray(master.products)})[1 + floor(r_item * ${master.products.length}::int)::int] end,
          received = case when live then ${END}::date - floor(r_date * 40)::int
                          else ${END}::date - 60 - floor(r_date * 1500)::int end,
          status = case when live and r_status < 0.03 then 'quarantine' when live and r_status < 0.05 then 'rejected' else 'available' end,
          cons = case when live then round((q * (0.2 + 0.6 * r_f) / 3)::numeric, 4) else q / 3.0 end`);
      await db().execute(sql`update ms_gen set expires = received + 5 + floor(r_life * 300)::int`);
      await db().execute(sql`
        insert into stock_lots (id, workspace_id, item_id, lot_code, supplier_id, received_on, expires_on, expiry_type, status)
        select lot_id, ${workspaceId}, item_id, ${tag} || '-' || g, case when is_ing then sup_id end, received, expires,
               'best_before', status
        from ms_gen`);
      await db().execute(sql`
        create temp table ms_mv as
        select gen_random_uuid() as id, lot_id, item_id, loc_id, f, j,
               case when j = 0 then q else -cons end as quantity,
               case when j = 0 then (case when is_ing then 'receipt' else 'production' end)
                    else (case when is_ing then 'consumption' else 'despatch' end) end as type,
               received + j as occurred
        from ms_gen cross join generate_series(0, 3) j`);
      await db().execute(sql`
        insert into stock_movements (id, workspace_id, lot_id, item_id, location_id, quantity, type, reference, actor_id, occurred_at)
        select id, ${workspaceId}, lot_id, item_id, loc_id, quantity, type, ${tag}, ${actors[0]}::uuid,
               occurred::timestamptz + interval '9 hours'
        from ms_mv`);
      await db().execute(sql`
        insert into ms_chunk (entity, entity_id, action, data, actor_id, facility_id, k)
        select 'stock_lot', lot_id, 'upsert',
               jsonb_build_object('id', lot_id, 'workspaceId', ${workspaceId}::uuid, 'itemId', item_id,
                 'lotCode', ${tag} || '-' || g, 'supplierId', case when is_ing then sup_id end, 'status', status,
                 'receivedOn', received, 'expiresOn', expires, 'expiryType', 'best_before', 'deletedAt', null),
               -- Lots are Never in the plan (a lot can sit in several facilities): no stamp.
               (${uuidArray(actors)})[1 + floor(random() * ${actors.length}::int)::int], null, random()
        from ms_gen`);
      await db().execute(sql`
        insert into ms_chunk (entity, entity_id, action, data, actor_id, facility_id, k)
        select 'stock_movement', id, 'upsert',
               jsonb_build_object('id', id, 'workspaceId', ${workspaceId}::uuid, 'lotId', lot_id, 'itemId', item_id,
                 'locationId', loc_id, 'quantity', quantity, 'type', type, 'reference', ${tag},
                 'occurredAt', occurred::timestamptz + interval '9 hours'),
               (${uuidArray(actors)})[1 + floor(random() * ${actors.length}::int)::int], (${facs})[1 + f], random()
        from ms_mv`);
      await db().execute(sql`drop table ms_gen`);
      await db().execute(sql`drop table ms_mv`);
    }
    for (const [bucket, share] of Object.entries(shares)) {
      if (bucket === "stock") continue;
      const count = Math.round(rows * share);
      if (count <= 0) continue;
      await db().execute(sql`
        insert into ms_chunk (entity, entity_id, action, data, actor_id, facility_id, k)
        select t.entity, g.nid, t.action,
               case when t.data is null then null else
                 t.data || jsonb_build_object('id', g.nid)
                   || case when t.data->>'locationId' is not null then jsonb_build_object('locationId', g.loc) else '{}'::jsonb end
                   || case when t.data->>'outputLocationId' is not null then jsonb_build_object('outputLocationId', g.loc) else '{}'::jsonb end
                   || case when t.data->>'deliveryLocationId' is not null then jsonb_build_object('deliveryLocationId', g.loc) else '{}'::jsonb end
                   || case when t.data->>'lineId' is not null then jsonb_build_object('lineId', g.line) else '{}'::jsonb end
               end,
               (${uuidArray(actors)})[1 + floor(random() * ${actors.length}::int)::int],
               case when t.entity = any(${`{${[...FACILITY_STAMPED_ENTITIES].join(",")}}`}::text[]) then (${facs})[1 + g.f] end,
               random()
        from (
          select gen_random_uuid() as nid, f,
                 (${locs})[1 + f * ${LOCATIONS_PER_FACILITY}::int + floor(random() * ${LOCATIONS_PER_FACILITY}::int)::int] as loc,
                 (${uuidArray(lineIds)})[1 + f * ${LINES_PER_FACILITY}::int + floor(random() * ${LINES_PER_FACILITY}::int)::int] as line,
                 floor(random() * (select count(*) from ms_tpl where bucket = ${bucket}))::int as pick
          from (select ${pickFacility} as f from generate_series(1, ${count}::int)) s
        ) g
        join ms_tpl t on t.bucket = ${bucket} and t.n = g.pick`);
    }
    const stamp = SYNC_FACILITY_COLUMN ? sql`, ${sql.identifier(SYNC_FACILITY_COLUMN)}` : sql``;
    const stampValue = SYNC_FACILITY_COLUMN ? sql`, facility_id` : sql``;
    await db().execute(sql`
      insert into sync_changes (workspace_id, entity, entity_id, action, data, actor_id${stamp})
      select ${workspaceId}, entity, entity_id, action, data, actor_id${stampValue}
      from ms_chunk order by k`);
    await db().execute(sql`drop table ms_chunk`);
  }

  async function loadSyncLog(master: Awaited<ReturnType<typeof realActivity>>, activityCursor: string) {
    const templates = await loadTemplates(activityCursor);
    const available = new Set(
      rowsOf<{ bucket: string }>(await db().execute(sql`select distinct bucket from ms_tpl`)).map(
        (r) => r.bucket,
      ),
    );
    available.add("stock"); // the ledger is generated, not cloned
    // Buckets with no real rows to clone hand their share to `other`.
    const shares: Record<string, number> = {};
    const missing: string[] = [];
    for (const [bucket, share] of Object.entries(SYNC_MIX)) {
      if (available.has(bucket)) shares[bucket] = (shares[bucket] ?? 0) + share;
      else {
        missing.push(bucket);
        shares.other = (shares.other ?? 0) + share;
      }
    }
    const [{ existing }] = (await exec<{ existing: number }>(
      sql`select count(*)::int as existing from sync_changes where workspace_id = ${workspaceId}`,
    )) as [{ existing: number }];
    const toGenerate = Math.max(0, SYNC_ROWS - existing);
    const actors = memberUsers.map((m) => m.userId);
    const ids = {
      ingredients: master.ingredients.map((i) => i.id),
      products: master.products.map((p) => p.id),
      suppliers: master.suppliers.map((s) => s.id),
    };
    const chunks = Math.ceil(toGenerate / CHUNK);
    for (let chunk = 0; chunk < chunks; chunk++) {
      await loadChunk(chunk, Math.min(CHUNK, toGenerate - chunk * CHUNK), shares, ids, actors);
      sampleRss();
      if (chunk % 2 === 1) console.log(`MULTISITE loaded chunk ${chunk + 1}/${chunks}, rss ${peakRssMb} MB`);
    }
    await db().execute(sql`drop table ms_tpl`);
    for (const table of [
      "sync_changes",
      "stock_lots",
      "stock_movements",
      "stock_balances",
      "production_batches",
    ])
      await db().execute(sql`analyze ${sql.identifier(table)}`);
    const counts = await exec<{ entity: string; count: number }>(
      sql`select entity, count(*)::int as count from sync_changes where workspace_id = ${workspaceId} group by entity order by 2 desc`,
    );
    const [ledger] = await exec<{ lots: number; movements: number; bytes: number }>(sql`
      select (select count(*)::int from stock_lots) as lots, (select count(*)::int from stock_movements) as movements,
             (select avg(length(data::text))::int from sync_changes where workspace_id = ${workspaceId}) as bytes`);
    return {
      realRows: existing,
      generatedRows: toGenerate,
      totalRows: counts.reduce((sum, row) => sum + row.count, 0),
      averageDataBytes: ledger!.bytes,
      shares,
      missingBuckets: missing,
      templates,
      stockLots: ledger!.lots,
      stockMovements: ledger!.movements,
      topEntities: counts.slice(0, 25),
    };
  }

  /** Times a GET as the browser asks for it: the request plus reading the whole body. */
  async function measure(
    viewer: string,
    cookie: string,
    what: string,
    path: string,
    count: (body: any) => number,
  ) {
    const times: number[] = [];
    let body = "";
    for (let run = 0; run <= RUNS; run++) {
      const started = performance.now();
      const response = await w.ctx.req(`${WS}${path}`, { cookie });
      body = await response.text();
      const elapsed = performance.now() - started;
      expect(response.status, `${path}: ${body.slice(0, 200)}`).toBe(200);
      if (run > 0) times.push(elapsed);
    }
    const result: Measurement = {
      viewer,
      what,
      path,
      ...stats(times),
      bytes: Buffer.byteLength(body),
      gzipBytes: gzipSync(body).length,
      items: count(JSON.parse(body)),
    };
    if (path.startsWith("/bootstrap")) {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      result.collections = Object.fromEntries(
        Object.entries(parsed)
          .map(([key, value]) => [key, Buffer.byteLength(JSON.stringify(value))] as const)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8),
      );
    }
    results.push(result);
    sampleRss();
    return result;
  }

  /** A client that's far behind: every page from cursor 0, once, at the route's maximum page size. */
  async function replay(viewer: string, cookie: string) {
    let after = "0";
    let pages = 0;
    let changes = 0;
    let bytes = 0;
    const started = performance.now();
    for (;;) {
      const response = await w.ctx.req(`${WS}/sync?after=${after}&limit=1000`, { cookie });
      const text = await response.text();
      expect(response.status).toBe(200);
      const page = JSON.parse(text) as { changes: unknown[]; cursor: string; hasMore: boolean };
      pages++;
      changes += page.changes.length;
      bytes += Buffer.byteLength(text);
      after = page.cursor;
      if (!page.hasMore) break;
    }
    const totalMs = performance.now() - started;
    const result = {
      viewer,
      pages,
      changes,
      bytes,
      totalMs: round(totalMs),
      perPageMs: round(totalMs / pages),
    };
    replays.push(result);
    sampleRss();
    return result;
  }

  it("records the baseline", async () => {
    const started = performance.now();
    const master = await realActivity();
    seeding.realActivityMs = round(performance.now() - started);
    seeding.realRequests = w.requests;
    seeding.realFindings = w.findings.count();
    const [{ activityCursor }] = (await exec<{ activityCursor: string }>(
      sql`select coalesce(max(id), 0)::text as "activityCursor" from sync_changes where workspace_id = ${workspaceId}`,
    )) as [{ activityCursor: string }];
    await createFacilities(master);
    await createMembers();
    await createTeamsAndTasks();
    seeding.plannedBatches = await planBatches();
    sampleRss();
    seeding.sync = await loadSyncLog(master, activityCursor);
    seeding.totalMs = round(performance.now() - started);
    sampleRss();
    console.log("MULTISITE seeded", JSON.stringify({ ms: seeding.totalMs, rss: peakRssMb }));

    // Sign-in is rate limited per client: space the sign-ins out in application time.
    const signInAs = async (email: string) => {
      vi.setSystemTime(new Date(Date.now() + 60_000));
      const session = await signIn(w.ctx, email);
      expect(session.status, JSON.stringify(session.body)).toBe(200);
      return session.cookie;
    };
    const allMember = memberUsers[0]!;
    // A site member at the second facility (an ordinary outlet; the first also holds the plant's locations).
    const siteMember = memberUsers.find((m) => m.scope === "selected" && m.facilityIndexes[0] === 1)!;
    const viewers = [
      { key: "all-facilities", spec: allMember, cookie: await signInAs(allMember.email) },
      { key: "restricted", spec: siteMember, cookie: await signInAs(siteMember.email) },
    ];
    const ownerCookie = await signInAs("ada@knotworking.dev");

    const [range] = await exec<{ first: string; last: string }>(
      sql`select min(id)::text as first, max(id)::text as last from sync_changes where workspace_id = ${workspaceId}`,
    );
    const first = BigInt(range!.first) - 1n;
    const last = BigInt(range!.last);
    const span = last - first;
    const positions = [
      { what: "sync page at the start", after: first },
      { what: "sync page at 25%", after: first + span / 4n },
      { what: "sync page at 50%", after: first + span / 2n },
      { what: "sync page at 75%", after: first + (span * 3n) / 4n },
      { what: "sync page at the tail", after: last - BigInt(PAGE) / 2n },
    ];
    const from = END;
    const to = addDays(END, 13);
    // `/sync` and `/bootstrap` take no facility, now or in Phase 1: the plan's switcher is a
    // client-side filter over the member's whole scoped snapshot (section 6), so these measure
    // exactly what a client downloads.
    for (const viewer of viewers) {
      for (const position of positions) {
        await measure(
          viewer.key,
          viewer.cookie,
          position.what,
          `/sync?after=${position.after}&limit=${PAGE}`,
          (b) => b.changes.length,
        );
      }
      await measure(
        viewer.key,
        viewer.cookie,
        "bootstrap (windowed)",
        "/bootstrap?taskWindow=recent",
        (b) => b.tasks.length,
      );
      await measure(viewer.key, viewer.cookie, "bootstrap (full)", "/bootstrap", (b) => b.tasks.length);
      const site = facilityIds[viewer.spec.scope === "all" ? 1 : viewer.spec.facilityIndexes[0]!]!;
      await measure(viewer.key, viewer.cookie, "facility list", "/facilities", (b) => b.facilities.length);
      await measure(
        viewer.key,
        viewer.cookie,
        "facility stock report",
        `/facilities/${site}/stock`,
        (b) => b.rows.length,
      );
      await measure(
        viewer.key,
        viewer.cookie,
        "facility production report",
        `/facilities/${site}/production?from=${from}&to=${to}`,
        (b) => b.rows.length,
      );
    }
    await measure(
      "owner",
      ownerCookie,
      "facility stock report (all)",
      "/facilities/all/stock",
      (b) => b.rows.length,
    );
    await measure(
      "owner",
      ownerCookie,
      "facility production report (all)",
      `/facilities/all/production?from=${from}&to=${to}`,
      (b) => b.rows.length,
    );
    if (REPLAY) for (const viewer of viewers) await replay(viewer.key, viewer.cookie);

    const syncPages = (viewer: string) => {
      const pages = results.filter((r) => r.viewer === viewer && r.what.startsWith("sync page"));
      return {
        medianOfMediansMs: stats(pages.map((p) => p.medianMs)).medianMs,
        fastestMs: Math.min(...pages.map((p) => p.minMs)),
        slowestMs: Math.max(...pages.map((p) => p.maxMs)),
      };
    };
    const summary = {
      tier: TIER,
      sizes: {
        facilities: FACILITIES,
        members: MEMBERS,
        syncRows: SYNC_ROWS,
        tasks: TASKS,
        days: DAYS,
        runs: RUNS,
        page: PAGE,
      },
      store: process.env.SIM_PG_URL ? "postgres" : "pglite",
      machine: {
        cpus: cpus().length,
        cpuModel: cpus()[0]?.model,
        totalMemGb: round(totalmem() / 2 ** 30),
        node: process.version,
      },
      peakRssMb,
      headline: Object.fromEntries(
        viewers.map((v) => [
          v.key,
          {
            syncPage: syncPages(v.key),
            bootstrapWindowed: results.find((r) => r.viewer === v.key && r.what === "bootstrap (windowed)"),
            bootstrapFull: results.find((r) => r.viewer === v.key && r.what === "bootstrap (full)"),
          },
        ]),
      ),
      results,
      replays,
      seeding,
      scenario: {
        facilities: facilities.map((f) => ({
          ...f,
          id: facilityIds[f.index],
          locationIds: locationIds.slice(
            f.index * LOCATIONS_PER_FACILITY,
            (f.index + 1) * LOCATIONS_PER_FACILITY,
          ),
          lineIds: lineIds.slice(f.index * LINES_PER_FACILITY, (f.index + 1) * LINES_PER_FACILITY),
        })),
        viewers: viewers.map((v) => ({
          key: v.key,
          email: v.spec.email,
          scope: v.spec.scope,
          facilityIndexes: v.spec.facilityIndexes,
        })),
        allFacilitiesMembers: memberUsers.filter((m) => m.scope === "all").map((m) => m.email),
        restrictedMembers: memberUsers
          .filter((m) => m.scope === "selected")
          .map((m) => ({ email: m.email, facility: facilities[m.facilityIndexes[0]!]!.code })),
        syncFacilityColumn: SYNC_FACILITY_COLUMN,
      },
    };
    mkdirSync("sim/out", { recursive: true });
    writeFileSync("sim/out/multi-site-baseline.json", JSON.stringify(summary, null, 2));
    console.table(results.map(({ path: _path, collections: _collections, ...r }) => r));
    console.table(replays);
    console.log("MULTISITE_BASELINE", JSON.stringify({ tier: TIER, peakRssMb, headline: summary.headline }));

    const itemsOf = (what: string) =>
      viewers.map((v) => results.find((r) => r.viewer === v.key && r.what === what)!.items);
    // Tasks are Never scoped, so the bootstrap's tasks are the same for both, before and after Phase 1.
    const [allTasks, restrictedTasks] = itemsOf("bootstrap (windowed)");
    expect(restrictedTasks).toBe(allTasks);
    // Without the stamp a site member sees exactly what an all-facilities member sees on `/sync`.
    // With it (Phase 1), the facility filter drops other facilities' rows from their pages.
    const [allChanges, restrictedChanges] = itemsOf("sync page at 50%");
    if (SYNC_FACILITY_COLUMN) expect(restrictedChanges!).toBeLessThan(allChanges!);
    else expect(restrictedChanges).toBe(allChanges);
  }, 7_200_000);
});
