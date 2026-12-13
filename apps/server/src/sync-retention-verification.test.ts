import { appendFileSync } from "node:fs";
import {
  newId,
  SYNC_CURSOR_EXPIRED,
  SyncStore,
  tablesFromRows,
  type SyncChange,
  type SyncPage,
  type SyncRow,
  type SyncTables,
} from "@knotworking/core";
import {
  backfillSyncSummaries,
  getSyncFloor,
  ledgerCommands,
  pruneSyncHistory,
  SYNC_SUMMARY_CUTOVER_ENV,
  syncChanges,
  type Database,
} from "@knotworking/db";
import { and, eq, gt, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runSyncRetention } from "./services/sync-retention";
import { makeApp, signIn, type TestCtx } from "./test-utils";

/**
 * H2d (docs/plans/sync-retention.md, "Verification"): the summary cutover, the body backfill and
 * retention pruning together, through the API, on synthetic data only.
 *
 * The cutover is switched with `vi.stubEnv` and restored in `afterAll`: server test files share
 * workers (`isolate: false`) but run one after another in each, so nothing leaks into later files.
 * Set `SYNC_RETENTION_REPORT=<file>` to append the measured rows and bytes to that file.
 */

const WS = "/v1/workspaces/acme";
const DAY = 86_400_000;
/** Where to append the measured rows and bytes as JSON lines (synthetic data only); unset: nowhere. */
const reportPath = process.env.SYNC_RETENTION_REPORT;
const report = (name: string, rows: Record<string, unknown>[]) => {
  if (reportPath) appendFileSync(reportPath, `${JSON.stringify({ name, rows })}\n`);
};
const quiet = { log: () => {}, error: () => {} };
const text = (t: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: t }] }],
});
const rowsOf = <T>(result: unknown): T[] => ((result as { rows?: T[] }).rows ?? (result as T[])) as T[];

/** Bootstrap collections the web client keeps as sync tables (apps/web/src/lib/sync-model.ts). */
const collections = {
  teams: "team",
  teamMembers: "team_member",
  workflowStates: "workflow_state",
  labels: "label",
  projects: "project",
  initiatives: "initiative",
  projectTeams: "project_team",
  projectMilestones: "project_milestone",
  projectSections: "project_section",
  tasks: "task",
  taskViews: "task_view",
  cycles: "cycle",
  cycleSettings: "cycle_settings",
  taskLabels: "task_label",
  taskRelations: "task_relation",
  documents: "document",
  meetings: "meeting",
  meetingAttendees: "meeting_attendee",
  timeEntries: "time_entry",
} as const;
/** Changes after which the web client fetches a fresh snapshot (sync-model.ts `refetchOn`). */
const refetchOn = new Set([
  "workspace",
  "workspace_modules",
  "user",
  "workspace_member",
  "module_access",
  "facility_access",
  "facility_scope",
  "facility",
]);
/** Fields the web projection drops from rows (heavy or server-only). */
const omitted = ["content", "description", "deletedAt", "workspaceId", "labelIds"];

type Boot = Record<string, unknown> & { cursor: string; facilities: { id: string }[] };

function seedTables(boot: Boot): SyncTables {
  const rows: Record<string, SyncRow[]> = {};
  for (const [key, entity] of Object.entries(collections)) rows[entity] = (boot[key] ?? []) as SyncRow[];
  // Facilities refetch the snapshot on change; compared by id only.
  rows.facility = boot.facilities.map((f) => ({ id: f.id }));
  return tablesFromRows(rows);
}

/** The compared state: every collection's rows without omitted fields, plus facility ids. */
function normalize(tables: SyncTables) {
  const out: Record<string, unknown[]> = {};
  for (const entity of Object.values(collections)) {
    out[entity] = [...(tables[entity]?.values() ?? [])]
      .map((row) =>
        Object.fromEntries(
          Object.entries(row).filter(
            // A task's wire format leaves out a null `source`; its sync row carries `source: null`.
            ([k, v]) => !omitted.includes(k) && !(entity === "task" && k === "source" && v === null),
          ),
        ),
      )
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }
  out.facility = [...(tables.facility?.keys() ?? [])].sort();
  return out;
}

class Expired extends Error {}

/**
 * A replica that behaves like WorkspaceSync: a SyncStore pulling summary pages, which bootstraps
 * again on 410 `sync_cursor_expired` and after a change in `refetchOn`.
 */
class Replica {
  store: SyncStore;
  boot: Boot;
  /** Every change id this replica applied, across pulls and snapshots: a repeat fails the test. */
  private readonly seen = new Set<string>();
  /** Every change it applied, in order. */
  readonly received: SyncChange[] = [];
  expiries = 0;
  bootstraps = 0;
  emptyPages = 0;
  private refetch = false;

  constructor(
    private readonly env: Env,
    readonly cookie: string,
    state: { boot: Boot; tables?: SyncTables; cursor?: string },
    private readonly limit = 1000,
  ) {
    this.boot = state.boot;
    this.store = this.makeStore(state.tables ?? seedTables(state.boot), state.cursor ?? state.boot.cursor);
  }

  private makeStore(tables: SyncTables, cursor: string) {
    return new SyncStore({
      tables,
      cursor,
      pull: (after) => this.page(after),
      onChanges: (changes) => {
        for (const c of changes) {
          expect(this.seen.has(c.id), `change ${c.id} delivered twice`).toBe(false);
          this.seen.add(c.id);
          this.received.push(c);
        }
        if (changes.some((c) => refetchOn.has(c.entity))) this.refetch = true;
      },
    });
  }

  private async page(after: string): Promise<SyncPage> {
    const res = await this.env.ctx.req(`${WS}/sync?after=${after}&limit=${this.limit}&format=summary`, {
      cookie: this.cookie,
    });
    if (res.status === 410) {
      const body = await res.json();
      expect(body.error.code).toBe(SYNC_CURSOR_EXPIRED);
      expect(body).not.toHaveProperty("changes");
      throw new Expired(body.error.details.floor);
    }
    expect(res.status).toBe(200);
    const page = (await res.json()) as SyncPage;
    let last = BigInt(after);
    for (const change of page.changes) {
      // Summary pages never carry bodies, to anyone.
      for (const field of ["content", "description", "body", "filename"])
        expect(change.data ?? {}, `${change.entity} ${change.entityId}`).not.toHaveProperty(field);
      const id = BigInt(change.id);
      expect(id > last, "ids strictly increase within and across pages").toBe(true);
      last = id;
    }
    if (page.hasMore) expect(BigInt(page.cursor) > BigInt(after)).toBe(true);
    if (page.changes.length === 0 && page.hasMore) this.emptyPages++;
    return page;
  }

  private async rebootstrap() {
    this.bootstraps++;
    this.boot = await this.env.bootstrap(this.cookie);
    this.store.reset(seedTables(this.boot), this.boot.cursor);
  }

  /** Catches up, recovering from an expired cursor and refetching after access changes. */
  async pull() {
    const before = this.received.length;
    for (let attempts = 0; attempts < 5; attempts++) {
      try {
        await this.store.pull();
      } catch (err) {
        if (!(err instanceof Expired)) throw err;
        this.expiries++;
        await this.rebootstrap();
        continue;
      }
      if (!this.refetch) return this.received.slice(before);
      this.refetch = false;
      await this.rebootstrap();
    }
    throw new Error("replica did not settle");
  }

  /** A copy of this replica's confirmed state, as a device that goes offline now keeps it. */
  snapshot() {
    return { boot: this.boot, tables: this.store.getConfirmed(), cursor: this.store.cursor };
  }
}

interface Env {
  ctx: TestCtx;
  bootstrap(cookie: string): Promise<Boot>;
}

function makeEnv(ctx: TestCtx): Env {
  return {
    ctx,
    async bootstrap(cookie) {
      const res = await ctx.req(`${WS}/bootstrap`, { cookie });
      expect(res.status).toBe(200);
      return res.json();
    },
  };
}

/** Rows and logical JSON bytes the workspace's log retains, and how many of them carry bodies. */
async function logSize(db: Database, workspaceId: string) {
  const [row] = rowsOf<{ rows: number; bytes: number; bodies: number; body_bytes: number }>(
    await db.execute(sql`
      select count(*)::int as rows,
             coalesce(sum(octet_length(data::text)), 0)::int as bytes,
             count(*) filter (where data ?| array['content', 'description', 'body', 'filename'])::int as bodies,
             coalesce(sum(coalesce(octet_length((data -> 'content')::text), 0)
                        + coalesce(octet_length((data -> 'description')::text), 0)
                        + coalesce(octet_length((data -> 'body')::text), 0)), 0)::int as body_bytes
      from sync_changes where workspace_id = ${workspaceId}`),
  );
  return row!;
}

/** The reproduction's query (docs/plans/sync-retention.md), for one document. */
async function documentLog(db: Database, id: string) {
  const [row] = rowsOf<{ bodies: number; tombstones: number; body_bytes: number; revisions: number }>(
    await db.execute(sql`
      select count(*) filter (where data ? 'content')::int as bodies,
             count(*) filter (where action = 'delete')::int as tombstones,
             coalesce(sum(octet_length((data -> 'content')::text)), 0)::int as body_bytes,
             (select count(*) from document_revisions where document_id = ${id})::int as revisions
      from sync_changes
      where entity = 'document' and entity_id = ${id}`),
  );
  return row!;
}

/** Row count and content hash of every table except the sync log and its floors. */
async function evidence(db: Database) {
  const tables = rowsOf<{ name: string }>(
    await db.execute(sql`
      select table_name as name from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'
        and table_name not in ('sync_changes', 'sync_floors')
      order by table_name`),
  );
  const out: Record<string, string> = {};
  for (const { name } of tables) {
    const ident = `"${name.replaceAll('"', '""')}"`;
    const [row] = rowsOf<{ n: number; h: string }>(
      await db.execute(
        sql.raw(
          `select count(*)::int as n, md5(coalesce(string_agg(t::text, ',' order by t::text), '')) as h from ${ident} t`,
        ),
      ),
    );
    out[name] = `${row!.n}:${row!.h}`;
  }
  return out;
}

/** The whole log, for "a second pass changes nothing". */
async function logHash(db: Database, workspaceId: string) {
  const [row] = rowsOf<{ h: string }>(
    await db.execute(sql`
      select md5(coalesce(string_agg(t::text, ',' order by t.id), '')) as h
      from sync_changes t where workspace_id = ${workspaceId}`),
  );
  return row!.h;
}

afterAll(() => {
  vi.unstubAllEnvs();
});

describe("the 103-body reproduction after cutover, backfill and pruning", () => {
  let ctx: TestCtx;
  let ada: string;
  let workspaceId: string;
  let adaId: string;

  beforeAll(async () => {
    vi.stubEnv(SYNC_SUMMARY_CUTOVER_ENV, "0");
    ctx = await makeApp({ seed: true });
    ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    const boot = await makeEnv(ctx).bootstrap(ada);
    workspaceId = (boot.workspace as { id: string }).id;
    adaId = (boot.users as { id: string; email: string }[]).find(
      (u) => u.email === "ada@knotworking.dev",
    )!.id;
  }, 120_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await ctx?.handle.close();
  });

  const draft = (n: number) => text(`Synthetic draft ${n} ${"x".repeat(1024)}`);
  /** Create, 102 edits as the same owner within ten minutes, delete. */
  async function reproduce(title: string) {
    const created = await ctx.req(`${WS}/documents`, {
      method: "POST",
      cookie: ada,
      json: { title, content: draft(0) },
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    for (let n = 1; n <= 102; n++) {
      const res = await ctx.req(`${WS}/documents/${id}`, {
        method: "PATCH",
        cookie: ada,
        json: { content: draft(n) },
      });
      expect(res.status).toBe(200);
    }
    expect((await ctx.req(`${WS}/documents/${id}`, { method: "DELETE", cookie: ada })).status).toBe(204);
    expect((await ctx.req(`${WS}/documents/${id}`, { cookie: ada })).status).toBe(404);
    return id;
  }

  it("stores no bodies after cutover and backfill, and bounded rows after pruning; re-runs change nothing", async () => {
    const db = ctx.handle.db;
    // A receipt that must survive cleanup untouched (ledger commands are private retry receipts).
    await db.insert(ledgerCommands).values({
      workspaceId,
      actorId: adaId,
      commandId: newId(),
      operation: "synthetic",
      payloadHash: "0".repeat(64),
      result: { ok: true },
    });
    const measures: Record<string, unknown>[] = [];
    const measure = async (step: string, ids: string[]) => {
      const docs = await Promise.all(ids.map((id) => documentLog(db, id)));
      const sum = (k: keyof (typeof docs)[number]) => docs.reduce((n, d) => n + d[k], 0);
      const row = {
        step,
        docBodies: sum("bodies"),
        docTombstones: sum("tombstones"),
        docBodyBytes: sum("body_bytes"),
        revisions: sum("revisions"),
        ...(await logSize(db, workspaceId)),
      };
      measures.push(row);
      return row;
    };
    const base = await logSize(db, workspaceId);
    measures.push({ step: "seeded", ...base });

    // Upgraded installation: bodies written before the cutover.
    const legacy = await reproduce("Reproduction (legacy)");
    expect(await measure("legacy: after delete", [legacy])).toMatchObject({
      docBodies: 103,
      docTombstones: 1,
      revisions: 1,
    });
    const legacyBytes = (await documentLog(db, legacy)).body_bytes;
    expect(legacyBytes).toBeGreaterThan(103 * 1024);

    vi.stubEnv(SYNC_SUMMARY_CUTOVER_ENV, "1");
    // Fresh installation (or new writes after the cutover): nothing to backfill.
    const fresh = await reproduce("Reproduction (cutover)");
    expect(await documentLog(db, fresh)).toMatchObject({
      bodies: 0,
      tombstones: 1,
      body_bytes: 0,
      revisions: 1,
    });
    await measure("cutover: new document after delete", [legacy, fresh]);
    const before = await evidence(db);

    // Backfill: dry run counts, then an interrupted apply (one batch) and a resume.
    const dry = await backfillSyncSummaries(db, { workspaceId });
    expect(dry.updated).toBe(0);
    expect(dry.fields["document.content"]!.rows).toBeGreaterThanOrEqual(103);
    expect((await documentLog(db, legacy)).bodies).toBe(103);
    const first = await backfillSyncSummaries(db, { workspaceId, apply: true, batchSize: 40, maxBatches: 1 });
    expect(first.next).not.toBeNull();
    let resume = first.next;
    let updated = first.updated;
    while (resume) {
      const next = await backfillSyncSummaries(db, { workspaceId, apply: true, batchSize: 40, resume });
      updated += next.updated;
      resume = next.next;
    }
    expect(updated).toBe(dry.rows);
    expect(await documentLog(db, legacy)).toMatchObject({ bodies: 0, tombstones: 1, body_bytes: 0 });
    const afterBackfill = await measure("after backfill", [legacy, fresh]);
    expect(afterBackfill.bodies).toBe(0);
    expect(afterBackfill.body_bytes).toBe(0);
    // A second pass finds nothing and changes nothing.
    const hash = await logHash(db, workspaceId);
    expect(await backfillSyncSummaries(db, { workspaceId, apply: true })).toMatchObject({
      rows: 0,
      updated: 0,
    });
    expect(await logHash(db, workspaceId)).toBe(hash);

    // Pruning: everything so far is long ago. Interrupted after two batches, then resumed.
    await db
      .update(syncChanges)
      .set({ createdAt: sql`now() - interval '400 days'` })
      .where(eq(syncChanges.workspaceId, workspaceId));
    const olderThan = new Date(Date.now() - 30 * DAY);
    const plan = await pruneSyncHistory(db, { olderThan, workspaceId });
    expect(plan.pruned).toBe(afterBackfill.rows - 1);
    const partial = await pruneSyncHistory(db, {
      olderThan,
      workspaceId,
      apply: true,
      batchSize: 50,
      maxBatches: 2,
    });
    expect(partial).toMatchObject({ pruned: 100, next: workspaceId });
    const partialFloor = await getSyncFloor(db, workspaceId);
    // Mid-cleanup a client at the floor still reads; one below it gets 410.
    expect((await ctx.req(`${WS}/sync?after=${partialFloor}&format=summary`, { cookie: ada })).status).toBe(
      200,
    );
    expect(
      (await ctx.req(`${WS}/sync?after=${partialFloor - 1n}&format=summary`, { cookie: ada })).status,
    ).toBe(410);
    const rest = await pruneSyncHistory(db, { olderThan, workspaceId, apply: true, batchSize: 50 });
    expect(rest.next).toBeNull();
    expect(partial.pruned + rest.pruned).toBe(plan.pruned);
    const pruned = await measure("after pruning", [legacy, fresh]);
    // Only the workspace's newest row (the second document's tombstone) is kept.
    expect(pruned).toMatchObject({ rows: 1, docBodies: 0, docTombstones: 1, docBodyBytes: 0, body_bytes: 0 });
    const floor = await getSyncFloor(db, workspaceId);
    const hashAfter = await logHash(db, workspaceId);
    expect(await pruneSyncHistory(db, { olderThan, workspaceId, apply: true })).toMatchObject({ pruned: 0 });
    expect(await getSyncFloor(db, workspaceId)).toBe(floor);
    expect(await logHash(db, workspaceId)).toBe(hashAfter);
    expect(await backfillSyncSummaries(db, { workspaceId, apply: true })).toMatchObject({
      rows: 0,
      updated: 0,
    });

    // Evidence, receipts, revisions and the documents themselves are untouched by cleanup.
    const after = await evidence(db);
    expect(after).toEqual(before);
    expect(after.ledger_commands!.startsWith("1:")).toBe(true);

    // Nothing comes back: the documents stay deleted for a fresh client and for one at the floor.
    const boot = await makeEnv(ctx).bootstrap(ada);
    const docIds = (boot.documents as { id: string }[]).map((d) => d.id);
    expect(docIds).not.toContain(legacy);
    expect(docIds).not.toContain(fresh);
    const page = await (await ctx.req(`${WS}/sync?after=${floor}&format=summary`, { cookie: ada })).json();
    expect(
      page.changes.filter((c: SyncChange) => c.action === "upsert" && [legacy, fresh].includes(c.entityId)),
    ).toEqual([]);
    expect(JSON.stringify(page)).not.toContain("Synthetic draft");
    report("103-body reproduction", measures);
  }, 180_000);
});

describe("sustained writes with retention: bounded log, equivalent replicas", () => {
  const ROUNDS = 12;
  const RETENTION_DAYS = 2;
  let ctx: TestCtx;
  let env: Env;
  let ada: string;
  let marcus: string;
  let workspaceId: string;
  let marcusId: string;
  let teamId: string;
  let facilityA: string;
  let facilityB: string;

  beforeAll(async () => {
    vi.stubEnv(SYNC_SUMMARY_CUTOVER_ENV, "1");
    ctx = await makeApp({ seed: true });
    env = makeEnv(ctx);
    ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    marcus = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const boot = await env.bootstrap(ada);
    workspaceId = (boot.workspace as { id: string }).id;
    marcusId = (boot.users as { id: string; email: string }[]).find(
      (u) => u.email === "marcus@knotworking.dev",
    )!.id;
    // A team Marcus belongs to (Sales in the seed).
    const teams = boot.teams as { id: string }[];
    const members = boot.teamMembers as { teamId: string; userId: string }[];
    teamId = members.find((m) => m.userId === marcusId)?.teamId ?? teams[0]!.id;
  }, 120_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await ctx?.handle.close();
  });

  const send = async (method: string, path: string, json?: unknown, cookie = ada) => {
    const res = await ctx.req(`${WS}${path}`, { method, cookie, json });
    expect(res.status, `${method} ${path}`).toBeLessThan(300);
    return res.status === 204 ? null : res.json();
  };

  it("keeps rows and bytes bounded and every replica equal to a fresh bootstrap plus detail reads", async () => {
    const db = ctx.handle.db;
    const start = new Date(Date.now() - 365 * DAY);
    const dayOf = (round: number) => new Date(start.getTime() + round * DAY);
    let stamped = 0n;
    /** Simulated time: every row written since the last call belongs to `round`'s day. */
    const stamp = async (round: number) => {
      const rows = await db
        .update(syncChanges)
        .set({ createdAt: dayOf(round) })
        .where(and(eq(syncChanges.workspaceId, workspaceId), gt(syncChanges.id, stamped)))
        .returning({ id: syncChanges.id });
      for (const r of rows) if (r.id > stamped) stamped = r.id;
      return rows.length;
    };

    facilityA = (await send("POST", "/facilities", { code: "VA", name: "Verify A" })).id;
    facilityB = (await send("POST", "/facilities", { code: "VB", name: "Verify B" })).id;
    const written: number[] = [];
    const seeded = await stamp(-1);

    // The expected final version of every document and task this run touches.
    const docs = new Map<string, { title: string; body: string; parentId: string | null; live: boolean }>();
    const tasks = new Map<string, { title: string; body: string; live: boolean }>();
    const rootsByRound: [string, string][] = [];
    const users = { ada, marcus };
    type Who = keyof typeof users;
    const live: Record<Who, Replica> = {
      ada: new Replica(env, ada, { boot: await env.bootstrap(ada) }),
      // Small pages: filtered rows produce empty pages that must still advance the cursor.
      marcus: new Replica(env, marcus, { boot: await env.bootstrap(marcus) }, 7),
    };
    const history: Record<Who, ReturnType<Replica["snapshot"]>[]> = { ada: [], marcus: [] };
    const offline: Record<Who, Replica> = {
      ada: new Replica(env, ada, live.ada.snapshot()),
      marcus: new Replica(env, marcus, live.marcus.snapshot(), 7),
    };
    let marcusRestricted = false;
    let marcusDocs = true;
    const rounds: Record<string, unknown>[] = [];

    /** A fresh authorised bootstrap plus detail reads, checked against the expected versions. */
    const fresh = async (who: Who) => {
      const boot = await env.bootstrap(users[who]);
      const tables = seedTables(boot);
      for (const row of tables.document?.values() ?? []) {
        const detail = await send("GET", `/documents/${row.id}`, undefined, users[who]);
        expect(detail.updatedAt).toBe(row.updatedAt);
        const expected = docs.get(row.id);
        if (expected) {
          expect(expected.live, `document ${row.id} resurrected`).toBe(true);
          expect(detail.title).toBe(expected.title);
          expect(detail.content).toEqual(text(expected.body));
        }
      }
      for (const row of tables.task?.values() ?? []) {
        const expected = tasks.get(row.id);
        if (!expected) continue;
        expect(expected.live, `task ${row.id} resurrected`).toBe(true);
        const detail = await send("GET", `/tasks/${row.id}`, undefined, users[who]);
        expect(detail.title).toBe(expected.title);
        expect(detail.description).toEqual(text(expected.body));
      }
      // Every live document and task this run wrote is there (when the viewer may read documents).
      for (const [id, d] of docs)
        expect(tables.document?.has(id) ?? false, `document ${id}`).toBe(
          d.live && (who === "ada" || marcusDocs),
        );
      for (const [id, t] of tasks) expect(tables.task?.has(id) ?? false, `task ${id}`).toBe(t.live);
      return normalize(tables);
    };

    const checkAccess = (who: Who, changes: SyncChange[]) => {
      // Body fields are checked on every summary page in Replica.page, for every replica.
      if (who !== "marcus") return;
      for (const c of changes) {
        if (marcusRestricted) expect(c.entity === "facility" && c.entityId === facilityB).toBe(false);
        if (!marcusDocs) expect(c.entity).not.toBe("document");
      }
    };

    let incrementalAtFloor = 0;
    for (let round = 0; round < ROUNDS; round++) {
      // ── Writes ──
      const root = await send("POST", "/documents", {
        title: `root ${round} v0`,
        content: text(`root ${round} v0`),
      });
      docs.set(root.id, { title: `root ${round} v0`, body: `root ${round} v0`, parentId: null, live: true });
      const child = await send("POST", "/documents", {
        title: `child ${round} v0`,
        parentId: root.id,
        content: text(`child ${round} v0`),
      });
      docs.set(child.id, {
        title: `child ${round} v0`,
        body: `child ${round} v0`,
        parentId: root.id,
        live: true,
      });
      rootsByRound.push([root.id, child.id]);
      for (const [id, d] of docs) {
        if (!d.live) continue;
        const version = `${d.title.replace(/ v\d+m?$/, "")} v${round + 1}`;
        await send("PATCH", `/documents/${id}`, { title: version, content: text(version) });
        Object.assign(d, { title: version, body: version });
      }
      if (marcusDocs) {
        const [id, d] = [...docs].find(([, d]) => d.live)!;
        const version = `${d.title}m`;
        await send("PATCH", `/documents/${id}`, { title: version, content: text(version) }, marcus);
        Object.assign(d, { title: version, body: version });
      }
      // Deleted parents: the root from two rounds ago goes, and its child with it.
      if (round >= 2) {
        const [rootId, childId] = rootsByRound[round - 2]!;
        await send("DELETE", `/documents/${rootId}`);
        docs.get(rootId)!.live = false;
        docs.get(childId)!.live = false;
      }
      for (let i = 0; i < 2; i++) {
        const title = `task ${round}.${i}`;
        const task = await send("POST", "/tasks", { teamId, title, description: text(`${title} v0`) });
        tasks.set(task.id, { title, body: `${title} v0`, live: true });
      }
      for (const [id, t] of tasks) {
        if (!t.live) continue;
        t.body = `${t.title} v${round + 1}`;
        await send("PATCH", `/tasks/${id}`, { description: text(t.body) });
      }
      const liveTasks = [...tasks].filter(([, t]) => t.live);
      await send(
        "POST",
        `/tasks/${liveTasks.at(-1)![0]}/comments`,
        { body: text(`comment ${round}`) },
        marcus,
      );
      // Steady volume: keep four live tasks.
      for (const [id] of liveTasks.slice(0, Math.max(0, liveTasks.length - 4))) {
        await send("DELETE", `/tasks/${id}`);
        tasks.get(id)!.live = false;
      }
      const label = await send("POST", "/labels", { name: `ephemeral ${round}` });
      await send("DELETE", `/labels/${label.id}`);
      // Facility changes make clients fetch a fresh snapshot, so only some rounds have them: the
      // others prove the pulled state alone matches.
      if (round === 1 || round === 7) {
        await send("PATCH", `/facilities/${facilityA}`, { name: `Verify A ${round}` });
        await send("PATCH", `/facilities/${facilityB}`, { name: `Verify B ${round}` });
      }
      // Access changes mid-run: Marcus loses facility B, later the Docs module.
      if (round === 3) {
        await send("PUT", `/members/${marcusId}/facility-access`, {
          scope: "selected",
          facilities: [{ facilityId: facilityA }],
        });
        marcusRestricted = true;
      }
      if (round === 5) {
        await send("PUT", `/members/${marcusId}/module-access/docs`, { level: "none" });
        marcusDocs = false;
        expect((await ctx.req(`${WS}/documents/${root.id}`, { cookie: marcus })).status).toBe(403);
      }
      written.push(await stamp(round));

      // ── Continuously connected replicas pull, and keep a copy as a device going offline now ──
      for (const who of ["ada", "marcus"] as const) {
        checkAccess(who, await live[who].pull());
        history[who].push(live[who].snapshot());
        expect(live[who].store.cursor).toBe(stamped.toString());
      }

      // ── Cleanup: a bounded (interrupted) prune, resumed, then retried; backfill retried ──
      const evidenceBefore = await evidence(db);
      const now = new Date(dayOf(round).getTime() + DAY / 2);
      let batches = 0;
      let pruned = 0;
      for (let next: string | null = workspaceId; next;) {
        const r = await pruneSyncHistory(db, {
          olderThan: new Date(now.getTime() - RETENTION_DAYS * DAY),
          apply: true,
          batchSize: 25,
          maxBatches: 1,
          workspaceId,
        });
        pruned += r.pruned;
        batches++;
        next = r.next;
      }
      // The API's own sweep (same cutoff) and the backfill find nothing more.
      expect(await runSyncRetention(db, RETENTION_DAYS, null, quiet, now)).toBeNull();
      expect(await backfillSyncSummaries(db, { workspaceId, apply: true })).toMatchObject({
        rows: 0,
        updated: 0,
      });
      expect(await evidence(db)).toEqual(evidenceBefore);

      // ── Retained rows are exactly the last RETENTION_DAYS rounds (plus older seed while it lasts) ──
      const floor = await getSyncFloor(db, workspaceId);
      const size = await logSize(db, workspaceId);
      const retained = [seeded, ...written].slice(Math.max(0, round - RETENTION_DAYS + 2));
      expect(size.rows).toBe(retained.reduce((a, b) => a + b, 0));
      expect(size.bodies).toBe(0);
      expect(size.body_bytes).toBe(0);
      const flooredRound = round - RETENTION_DAYS;
      if (flooredRound >= 0) expect(floor.toString()).toBe(history.ada[flooredRound]!.cursor);

      // ── Equivalence: live, at the floor, below the floor (offline), each against a fresh snapshot ──
      const counts: Record<string, number> = {};
      for (const who of ["ada", "marcus"] as const) {
        const expected = await fresh(who);
        checkAccess(who, await live[who].pull());
        expect(normalize(live[who].store.getConfirmed()), `${who} live`).toEqual(expected);
        if (flooredRound >= 0) {
          const atFloor = new Replica(
            env,
            users[who],
            history[who][flooredRound]!,
            who === "marcus" ? 7 : 1000,
          );
          expect(atFloor.store.cursor).toBe(floor.toString());
          const got = await atFloor.pull();
          checkAccess(who, got);
          expect(atFloor.expiries, `${who} at the floor`).toBe(0);
          // Without an access-related change above the floor it must catch up incrementally,
          // or the comparison below would only compare two fresh bootstraps.
          if (!got.some((c) => refetchOn.has(c.entity))) {
            expect(atFloor.bootstraps, `${who} at the floor catches up incrementally`).toBe(0);
            incrementalAtFloor++;
          }
          expect(normalize(atFloor.store.getConfirmed()), `${who} at the floor`).toEqual(expected);
          if (who === "ada") {
            // The owner sees everything: every retained change above the floor, once, in order.
            const kept = await db
              .select({ id: syncChanges.id })
              .from(syncChanges)
              .where(and(eq(syncChanges.workspaceId, workspaceId), gt(syncChanges.id, floor)))
              .orderBy(syncChanges.id);
            expect(got.map((c) => c.id)).toEqual(kept.map((r) => r.id.toString()));
            // Tombstones for documents deleted after the floor reach it.
            const deleted = got
              .filter((c) => c.entity === "document" && c.action === "delete")
              .map((c) => c.entityId);
            for (const id of deleted) expect(atFloor.store.getConfirmed().document?.has(id)).toBe(false);
          }
          counts[`${who}AtFloorChanges`] = got.length;
        }
        if (flooredRound >= 1) {
          const stale = new Replica(
            env,
            users[who],
            history[who][flooredRound - 1]!,
            who === "marcus" ? 7 : 1000,
          );
          checkAccess(who, await stale.pull());
          expect(stale.expiries, `${who} below the floor`).toBe(1);
          expect(normalize(stale.store.getConfirmed()), `${who} below the floor`).toEqual(expected);
        }
      }
      rounds.push({
        round,
        written: written.at(-1),
        pruned,
        batches,
        rows: size.rows,
        bytes: size.bytes,
        bodyBytes: size.body_bytes,
        floor: floor.toString(),
        ...counts,
      });
    }

    // A device offline since before the first round: 410, bootstrap, equal; nothing resurrected.
    for (const who of ["ada", "marcus"] as const) {
      checkAccess(who, await offline[who].pull());
      expect(offline[who].expiries).toBe(1);
      expect(normalize(offline[who].store.getConfirmed())).toEqual(await fresh(who));
    }
    // Marcus's small pages over filtered documents were empty and still moved the cursor on.
    expect(live.marcus.emptyPages).toBeGreaterThan(0);
    // The at-floor comparison exercised plain incremental catch-up, not only re-bootstraps.
    expect(incrementalAtFloor).toBeGreaterThan(0);
    // Access changes were followed by fresh snapshots, as the web client does.
    expect(live.marcus.bootstraps).toBeGreaterThanOrEqual(2);
    // Bounded: once retention applies, the log stops growing with the writes.
    const steady = rounds.slice(RETENTION_DAYS) as { rows: number; bytes: number }[];
    const total = written.reduce((a, b) => a + b, seeded);
    expect(Math.max(...steady.map((r) => r.rows))).toBeLessThan(total / 2);
    const maxRound = Math.max(...written);
    for (const r of steady) expect(r.rows).toBeLessThanOrEqual(RETENTION_DAYS * maxRound);
    report("sustained writes", rounds);
  }, 300_000);
});
