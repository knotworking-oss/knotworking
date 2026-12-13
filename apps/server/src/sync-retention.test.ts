import { moduleIds, SYNC_CURSOR_EXPIRED, type SyncChange } from "@knotworking/core";
import { getSyncFloor, syncChanges } from "@knotworking/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "./config";
import { biCacheStats, resetBiCache } from "./services/bi/cache";
import { runSyncRetention } from "./services/sync-retention";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const WS = "/v1/workspaces/acme";
const quiet = { log: () => {}, error: () => {} };

/** Sync history retention (docs/plans/sync-retention.md, H2c) through the API. */
describe("sync retention floor", () => {
  let ctx: TestCtx;
  let ada: string; // owner, every facility
  let marcus: string; // member restricted to facility A
  let workspaceId: string;
  let facilityA: string;
  let facilityB: string;

  const get = (path: string, cookie = ada) => ctx.req(`${WS}${path}`, { cookie });
  const json = async (path: string, cookie = ada, status = 200) => {
    const res = await get(path, cookie);
    expect(res.status, path).toBe(status);
    return res.json();
  };
  const send = async (method: string, path: string, body: unknown, status = 200) => {
    const res = await ctx.req(`${WS}${path}`, { method, cookie: ada, json: body });
    expect(res.status, path).toBe(status);
    return res.status === 204 ? null : res.json();
  };
  const feed = async (after: string, cookie = ada) => {
    const changes: SyncChange[] = [];
    for (let cursor = after; ;) {
      const page = await json(`/sync?after=${cursor}&limit=1000&format=summary`, cookie);
      changes.push(...page.changes);
      if (!page.hasMore) return { changes, cursor: page.cursor as string };
      cursor = page.cursor;
    }
  };
  const biCount = async () => {
    const spec = { dataset: "tasks", measures: ["task_count"] };
    return (await json(`/bi/query?spec=${encodeURIComponent(JSON.stringify(spec))}`)).rows[0].task_count;
  };
  const readyCursor = async (cookie = ada) => {
    const res = await get("/events", cookie);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes("\n\n")) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    return JSON.parse(/data: (.*)/.exec(text)![1]!).cursor as string;
  };

  beforeAll(async () => {
    ctx = await makeApp({ seed: true, activeModules: moduleIds });
    ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    marcus = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const boot = await json("/bootstrap");
    workspaceId = boot.workspace.id;
    const marcusId = boot.users.find((u: { email: string }) => u.email === "marcus@knotworking.dev").id;
    facilityA = (await send("POST", "/facilities", { code: "A", name: "Facility A" }, 201)).id;
    facilityB = (await send("POST", "/facilities", { code: "B", name: "Facility B" }, 201)).id;
    await send("PUT", `/members/${marcusId}/facility-access`, {
      scope: "selected",
      facilities: [{ facilityId: facilityA }],
    });
  }, 120_000);
  afterAll(() => ctx.handle.close());

  it("expires nothing while retention is off", async () => {
    expect(loadConfig({}).syncRetentionDays).toBe(0);
    expect(await getSyncFloor(ctx.handle.db, workspaceId)).toBe(0n);
    const page = await json("/sync?after=0&limit=5");
    expect(page.changes.length).toBeGreaterThan(0);
  });

  it("validates SYNC_RETENTION_DAYS when the API starts", () => {
    expect(loadConfig({ SYNC_RETENTION_DAYS: "90" }).syncRetentionDays).toBe(90);
    for (const value of ["5d", "-1", "1.5"])
      expect(() => loadConfig({ SYNC_RETENTION_DAYS: value })).toThrow("SYNC_RETENTION_DAYS");
  });

  it("prunes old history, refuses older cursors with 410 and keeps every high-water mark", async () => {
    resetBiCache();
    const before = await json("/bootstrap");
    const tasks = await biCount();
    expect(await readyCursor()).toBe(before.cursor);

    // Everything so far is synthetic history from long ago.
    await ctx.handle.db
      .update(syncChanges)
      .set({ createdAt: sql`now() - interval '400 days'` })
      .where(eq(syncChanges.workspaceId, workspaceId));
    expect(await runSyncRetention(ctx.handle.db, 30, null, quiet)).toBeNull();
    const floor = (await getSyncFloor(ctx.handle.db, workspaceId)).toString();
    expect(BigInt(floor)).toBeGreaterThan(0n);
    expect(BigInt(floor)).toBeLessThan(BigInt(before.cursor));

    // Bootstrap, the event stream and the BI cache see the same position as before pruning.
    expect((await json("/bootstrap")).cursor).toBe(before.cursor);
    expect(await readyCursor()).toBe(before.cursor);
    expect(await biCount()).toBe(tasks);
    expect(biCacheStats()).toMatchObject({ hits: 1, misses: 1 });

    for (const after of ["0", (BigInt(floor) - 1n).toString()]) {
      for (const format of ["", "&format=summary"]) {
        const res = await get(`/sync?after=${after}${format}`);
        expect(res.status).toBe(410);
        const body = await res.json();
        expect(body).toEqual({
          error: { code: SYNC_CURSOR_EXPIRED, message: expect.any(String), details: { floor } },
        });
        expect(body).not.toHaveProperty("changes");
      }
    }
    // A client exactly at the floor catches up: the kept newest row, then later changes.
    expect((await feed(floor)).cursor).toBe(before.cursor);
    // A second pass finds nothing more to prune.
    await runSyncRetention(ctx.handle.db, 30, null, quiet);
    expect((await getSyncFloor(ctx.handle.db, workspaceId)).toString()).toBe(floor);
  });

  it("gives a client at the floor every later change, tombstones included", async () => {
    const floor = (await getSyncFloor(ctx.handle.db, workspaceId)).toString();
    const label = await send("POST", "/labels", { name: "Ephemeral" }, 201);
    await send("DELETE", `/labels/${label.id}`, undefined, 204);
    const { changes } = await feed(floor);
    const own = changes.filter((c) => c.entityId === label.id);
    expect(own.map((c) => c.action)).toEqual(["upsert", "delete"]);
  });

  it("lets a stale restricted member bootstrap again with facility filters intact", async () => {
    const stale = await json("/sync?after=0", marcus, 410);
    expect(stale.error.code).toBe(SYNC_CURSOR_EXPIRED);

    const boot = await json("/bootstrap", marcus);
    const floor = await getSyncFloor(ctx.handle.db, workspaceId);
    expect(BigInt(boot.cursor)).toBeGreaterThanOrEqual(floor);
    const visible = boot.facilities.map((f: { id: string }) => f.id);
    expect(visible).toContain(facilityA);
    expect(visible).not.toContain(facilityB);

    await send("PATCH", `/facilities/${facilityA}`, { name: "Facility A renamed" });
    await send("PATCH", `/facilities/${facilityB}`, { name: "Facility B renamed" });
    const mine = (await feed(boot.cursor, marcus)).changes.filter((c) => c.entity === "facility");
    expect(mine.map((c) => c.entityId)).toEqual([facilityA]);
    const all = (await feed(boot.cursor)).changes.filter((c) => c.entity === "facility");
    expect(all.map((c) => c.entityId)).toEqual([facilityA, facilityB]);
  });
});
