import { newId } from "@knotworking/core";
import { asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DbHandle } from "./client";
import {
  getChangesAfter,
  getLatestCursor,
  getSyncFloor,
  recordChanges,
  SyncCursorExpiredError,
} from "./sync";
import {
  MAX_SYNC_RETENTION_DAYS,
  pruneSyncHistory,
  syncRetentionCutoff,
  syncRetentionDays,
  SYNC_RETENTION_DAYS_ENV,
} from "./sync-retention";
import { syncChanges, syncFloors, workspaces } from "./schema";
import { createTestDb } from "./testing";

const DAY = 86_400_000;
const now = new Date("2026-12-13T12:00:00Z");
const cutoff = new Date(now.getTime() - 30 * DAY);
const old = new Date(now.getTime() - 60 * DAY);
const recent = new Date(now.getTime() - DAY);

describe("SYNC_RETENTION_DAYS", () => {
  const parse = (value: string | undefined) => syncRetentionDays({ [SYNC_RETENTION_DAYS_ENV]: value });

  it("is off when unset, blank or 0 and accepts whole days", () => {
    expect(syncRetentionDays({})).toBe(0);
    expect(parse(undefined)).toBe(0);
    expect(parse("  ")).toBe(0);
    expect(parse("0")).toBe(0);
    expect(parse("90")).toBe(90);
    expect(parse(" 30 ")).toBe(30);
    expect(parse(String(MAX_SYNC_RETENTION_DAYS))).toBe(MAX_SYNC_RETENTION_DAYS);
  });

  it.each(["5d", "-1", "1.5", "1e3", "0x10", "+7", "Infinity", "NaN", "9007199254740993", "36501"])(
    "rejects %s",
    (value) => {
      expect(() => parse(value)).toThrow(SYNC_RETENTION_DAYS_ENV);
    },
  );

  it("computes the cutoff and refuses a non-positive period", () => {
    expect(syncRetentionCutoff(30, now)).toEqual(cutoff);
    expect(() => syncRetentionCutoff(0, now)).toThrow();
    expect(() => syncRetentionCutoff(1.5, now)).toThrow();
  });
});

describe("sync history pruning", () => {
  let handle: DbHandle;
  let a: string;
  let b: string;

  /** Appends one change and stamps its creation time. Returns its cursor. */
  const write = async (workspaceId: string, createdAt: Date, action: "upsert" | "delete" = "upsert") => {
    const id = await handle.db.transaction(async (tx) => {
      const entityId = newId();
      return recordChanges(tx, workspaceId, null, [
        {
          entity: "label",
          entityId,
          action,
          data: action === "upsert" ? { id: entityId, name: "Synthetic" } : null,
        },
      ]);
    });
    await handle.db.update(syncChanges).set({ createdAt }).where(eq(syncChanges.id, id));
    return id;
  };
  const ids = async (workspaceId: string) =>
    (
      await handle.db
        .select({ id: syncChanges.id })
        .from(syncChanges)
        .where(eq(syncChanges.workspaceId, workspaceId))
        .orderBy(asc(syncChanges.id))
    ).map((r) => r.id);

  beforeEach(async () => {
    handle = await createTestDb();
    const sorted = [newId(), newId()].sort();
    a = sorted[0]!;
    b = sorted[1]!;
    await handle.db.insert(workspaces).values([
      { id: a, slug: `retention-a-${a.slice(0, 8)}`, name: "A" },
      { id: b, slug: `retention-b-${b.slice(0, 8)}`, name: "B" },
    ]);
  });
  afterEach(() => handle.close());

  it("removes only the contiguous eligible prefix and advances the floor with it", async () => {
    // Interleaved writes: the identity values of one workspace have gaps.
    const a1 = await write(a, old);
    await write(b, old);
    const a2 = await write(a, old);
    const a3 = await write(a, recent); // stops the prefix
    const a4 = await write(a, old); // older timestamp, later cursor: must survive until a3 goes
    const a5 = await write(a, old, "delete");
    const a6 = await write(a, recent);
    const before = await getLatestCursor(handle.db, a);
    const otherBefore = await ids(b);

    const report = await pruneSyncHistory(handle.db, { olderThan: cutoff, apply: true, workspaceId: a });
    expect(report).toMatchObject({ apply: true, pruned: 2, floors: { [a]: a2.toString() }, next: null });
    expect(await ids(a)).toEqual([a3, a4, a5, a6]);
    expect(await getSyncFloor(handle.db, a)).toBe(a2);
    expect(await getLatestCursor(handle.db, a)).toBe(before);
    expect(await ids(b)).toEqual(otherBefore);
    expect(await getSyncFloor(handle.db, b)).toBe(0n);
    expect(a1).toBeLessThan(a2);

    // Once a3 ages out, the prefix runs up to (not including) the newest row.
    await handle.db.update(syncChanges).set({ createdAt: old }).where(eq(syncChanges.id, a3));
    await handle.db.update(syncChanges).set({ createdAt: old }).where(eq(syncChanges.id, a6));
    expect(
      await pruneSyncHistory(handle.db, { olderThan: cutoff, apply: true, workspaceId: a }),
    ).toMatchObject({
      pruned: 3,
      floors: { [a]: a5.toString() },
    });
    expect(await ids(a)).toEqual([a6]);
    expect(await getLatestCursor(handle.db, a)).toBe(before);

    // Idempotent: nothing left to prune, the floor stays.
    expect(
      await pruneSyncHistory(handle.db, { olderThan: cutoff, apply: true, workspaceId: a }),
    ).toMatchObject({
      pruned: 0,
      floors: {},
    });
    expect(await getSyncFloor(handle.db, a)).toBe(a5);
  });

  it("rejects cursors below the floor and gives a client at the floor every later change, tombstones included", async () => {
    const a1 = await write(a, old);
    const a2 = await write(a, old);
    const a3 = await write(a, recent, "delete");
    const a4 = await write(a, recent);
    await pruneSyncHistory(handle.db, { olderThan: cutoff, apply: true });
    expect(await getSyncFloor(handle.db, a)).toBe(a2);

    for (const after of [0n, a1, a2 - 1n]) {
      const err = await getChangesAfter(handle.db, a, after, 500).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SyncCursorExpiredError);
      expect((err as SyncCursorExpiredError).floor).toBe(a2.toString());
    }
    const page = await getChangesAfter(handle.db, a, a2, 500);
    expect(page.changes.map((c) => [c.id, c.action])).toEqual([
      [a3.toString(), "delete"],
      [a4.toString(), "upsert"],
    ]);
    expect(page.cursor).toBe(a4.toString());
    // A bootstrap's cursor (the high-water mark) is at or above the floor and pulls cleanly.
    const latest = await getLatestCursor(handle.db, a);
    expect(BigInt(latest)).toBeGreaterThanOrEqual(a2);
    expect(await getChangesAfter(handle.db, a, BigInt(latest), 500)).toMatchObject({
      changes: [],
      hasMore: false,
    });
  });

  it("dry-runs without changing anything and works in bounded, resumable batches", async () => {
    const written = [];
    for (let i = 0; i < 5; i++) written.push(await write(a, old));
    for (let i = 0; i < 3; i++) written.push(await write(b, old));
    const dry = await pruneSyncHistory(handle.db, { olderThan: cutoff, batchSize: 2 });
    // Every row but each workspace's newest.
    expect(dry).toMatchObject({ apply: false, pruned: 6, next: null });
    expect(await handle.db.select().from(syncFloors)).toEqual([]);
    expect(await ids(a)).toHaveLength(5);

    const first = await pruneSyncHistory(handle.db, {
      olderThan: cutoff,
      apply: true,
      batchSize: 2,
      maxBatches: 1,
    });
    expect(first).toMatchObject({ pruned: 2, next: a });
    const second = await pruneSyncHistory(handle.db, {
      olderThan: cutoff,
      apply: true,
      batchSize: 2,
      maxBatches: 2,
      resume: first.next,
    });
    // The second batch found a finished, so the run stops at b.
    expect(second).toMatchObject({ pruned: 2, next: b });
    const rest = await pruneSyncHistory(handle.db, {
      olderThan: cutoff,
      apply: true,
      batchSize: 2,
      resume: second.next,
    });
    expect(rest).toMatchObject({ pruned: 2, next: null });
    expect(await ids(a)).toEqual([written[4]]);
    expect(await ids(b)).toEqual([written[7]]);
    expect(await getSyncFloor(handle.db, a)).toBe(written[3]);
    expect(await getSyncFloor(handle.db, b)).toBe(written[6]);
  });

  it("never lowers a floor and keeps the high-water mark at least the floor", async () => {
    await write(a, old);
    const a2 = await write(a, old);
    await write(a, recent);
    // As after restoring a log from before a later prune: the stored floor is ahead.
    await handle.db.insert(syncFloors).values({ workspaceId: a, floor: a2 + 1000n });
    await pruneSyncHistory(handle.db, { olderThan: cutoff, apply: true, workspaceId: a });
    expect(await getSyncFloor(handle.db, a)).toBe(a2 + 1000n);
    expect(await getLatestCursor(handle.db, a)).toBe((a2 + 1000n).toString());
  });

  it("validates its options", async () => {
    await expect(pruneSyncHistory(handle.db, { olderThan: new Date(Number.NaN) })).rejects.toThrow(
      "olderThan",
    );
    await expect(pruneSyncHistory(handle.db, { olderThan: cutoff, batchSize: 0 })).rejects.toThrow(
      "batchSize",
    );
    await expect(pruneSyncHistory(handle.db, { olderThan: cutoff, maxBatches: Number.NaN })).rejects.toThrow(
      "maxBatches",
    );
    await expect(pruneSyncHistory(handle.db, { olderThan: cutoff, workspaceId: "" })).rejects.toThrow(
      "workspaceId",
    );
  });

  it("drops the floor with its workspace", async () => {
    await write(a, old);
    await write(a, old);
    await pruneSyncHistory(handle.db, { olderThan: cutoff, apply: true });
    await handle.db.execute(sql`delete from workspaces where id = ${a}`);
    expect(await handle.db.select().from(syncFloors)).toEqual([]);
  });
});
