import { newId } from "@knotworking/core";
import {
  backfillSyncSummaries,
  createDb,
  getChangesAfter,
  getLatestCursor,
  getSyncFloor,
  migrateDb,
  pruneSyncHistory,
  recordChanges,
  SYNC_SUMMARY_CUTOVER_ENV,
  SyncCursorExpiredError,
  syncChanges,
  workspaces,
  type DbHandle,
} from "@knotworking/db";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import { afterAll, expect, it, vi } from "vitest";

/**
 * H2d on PostgreSQL (docs/plans/sync-retention.md, "Verification"): pruning and the body backfill
 * run while several connections write, and a client sitting exactly at the eventual floor pulls
 * throughout. Needs `TEST_POSTGRES_URL`; synthetic rows in a throwaway workspace.
 */
const url = process.env.TEST_POSTGRES_URL;
const replicaRead = { isolationLevel: "repeatable read", accessMode: "read only" } as const;
const body = (n: number) => ({
  type: "doc",
  content: [{ type: "text", text: `Synthetic ${n} ${"x".repeat(256)}` }],
});

afterAll(() => {
  vi.unstubAllEnvs();
});

/** One document change in its own transaction, optionally holding the lock a little; returns its cursor. */
const writeDoc = (
  handle: DbHandle,
  workspaceId: string,
  n: number,
  action: "upsert" | "delete",
  holdMs = 0,
) =>
  handle.db.transaction(async (tx) => {
    const entityId = newId();
    const id = await recordChanges(tx, workspaceId, null, [
      { entity: "document", entityId, action, data: { id: entityId, title: `Doc ${n}`, content: body(n) } },
    ]);
    if (holdMs) await tx.execute(sql`select pg_sleep(${holdMs / 1000})`);
    return id;
  });

it.skipIf(!url)(
  "a client at the floor gets every committed change while writers, pruning and the backfill run together",
  async () => {
    const handles = [createDb(url), createDb(url), createDb(url), createDb(url)] as const;
    const [admin, writers, cleaner, reader] = handles;
    const workspaceId = newId();
    try {
      await migrateDb(admin);
      await admin.db
        .insert(workspaces)
        .values({ id: workspaceId, slug: `verify-${workspaceId.slice(-12)}`, name: "Verification" });

      // Legacy history: 60 rows with bodies, written before the cutover.
      vi.stubEnv(SYNC_SUMMARY_CUTOVER_ENV, "0");
      const legacy: bigint[] = [];
      for (let n = 0; n < 60; n++) legacy.push(await writeDoc(admin, workspaceId, n, "upsert"));
      // The first 40 are old enough to prune; the 41st stops the prefix, so the floor ends exactly there.
      const floorTarget = legacy[39]!;
      await admin.db
        .update(syncChanges)
        .set({ createdAt: sql`now() - interval '400 days'` })
        .where(and(eq(syncChanges.workspaceId, workspaceId), lte(syncChanges.id, floorTarget)));
      const staleCursor = legacy[9]!;

      vi.stubEnv(SYNC_SUMMARY_CUTOVER_ENV, "1");
      let writing = true;
      const written: bigint[] = [];
      // Four writers, 25 transactions each; every fifth is a tombstone.
      const writing$ = Promise.all(
        Array.from({ length: 4 }, (_, w) =>
          (async () => {
            for (let i = 0; i < 25; i++) {
              const n = 1000 + w * 100 + i;
              written.push(await writeDoc(writers, workspaceId, n, i % 5 === 4 ? "delete" : "upsert", 2));
            }
          })(),
        ),
      ).finally(() => (writing = false));
      // Pruning one small batch at a time, resumed until done.
      const pruning$ = (async () => {
        let batches = 0;
        const olderThan = new Date(Date.now() - 30 * 86_400_000);
        for (let next: string | null = workspaceId; next; batches++) {
          next = (
            await pruneSyncHistory(cleaner.db, {
              olderThan,
              apply: true,
              batchSize: 5,
              maxBatches: 1,
              workspaceId,
            })
          ).next;
        }
        return batches;
      })();
      // The body backfill, interrupted every batch and resumed.
      const backfill$ = (async () => {
        let updated = 0;
        let resume = null as Awaited<ReturnType<typeof backfillSyncSummaries>>["next"];
        do {
          const r = await backfillSyncSummaries(
            cleaner.db,
            { workspaceId, apply: true, batchSize: 7, maxBatches: 1, resume },
            { [SYNC_SUMMARY_CUTOVER_ENV]: "1" },
          );
          updated += r.updated;
          resume = r.next;
        } while (resume);
        return updated;
      })();
      // A client at the floor-to-be pulls in one snapshot per page, as /sync does, the whole time.
      const received: bigint[] = [];
      let cursor = floorTarget;
      const pull = async () => {
        for (;;) {
          const page = await reader.db.transaction(
            (tx) => getChangesAfter(tx, workspaceId, cursor, 10),
            replicaRead,
          );
          received.push(...page.changes.map((c) => BigInt(c.id)));
          cursor = BigInt(page.cursor);
          if (!page.hasMore) return;
        }
      };
      const following$ = (async () => {
        let pulls = 0;
        while (writing) {
          await pull();
          pulls++;
          await new Promise((resolve) => setTimeout(resolve, 3));
        }
        await pull();
        return pulls;
      })();

      const [, batches, updated, pulls] = await Promise.all([writing$, pruning$, backfill$, following$]);
      expect(batches).toBeGreaterThan(1);
      expect(pulls).toBeGreaterThan(1);
      // Legacy rows the backfill reached before pruning deleted them; never more than there were.
      expect(updated).toBeLessThanOrEqual(60);

      expect(await getSyncFloor(admin.db, workspaceId)).toBe(floorTarget);
      const kept = await admin.db
        .select({ id: syncChanges.id, data: syncChanges.data })
        .from(syncChanges)
        .where(eq(syncChanges.workspaceId, workspaceId))
        .orderBy(asc(syncChanges.id));
      // Nothing at or below the floor is left, no body is, and nothing above it was lost.
      expect(kept.every((r) => r.id > floorTarget)).toBe(true);
      expect(kept.filter((r) => r.data && "content" in r.data)).toEqual([]);
      const expected = [...legacy.slice(40), ...written].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      expect(kept.map((r) => r.id)).toEqual(expected);
      // The client at the floor received each of them once, in order: no gap, no duplicate.
      expect(received).toEqual(expected);
      expect(new Set(received).size).toBe(received.length);

      // A stale client is refused, bootstraps (high-water mark) and continues from there.
      await expect(
        reader.db.transaction((tx) => getChangesAfter(tx, workspaceId, staleCursor, 10), replicaRead),
      ).rejects.toBeInstanceOf(SyncCursorExpiredError);
      const latest = BigInt(await getLatestCursor(reader.db, workspaceId));
      expect(latest).toBe(expected.at(-1));
      const late = await writeDoc(writers, workspaceId, 9999, "delete");
      const page = await reader.db.transaction(
        (tx) => getChangesAfter(tx, workspaceId, latest, 10),
        replicaRead,
      );
      expect(page.changes.map((c) => [BigInt(c.id), c.action])).toEqual([[late, "delete"]]);

      // Re-running both cleanups changes nothing.
      const olderThan = new Date(Date.now() - 30 * 86_400_000);
      expect(await pruneSyncHistory(admin.db, { olderThan, apply: true, workspaceId })).toMatchObject({
        pruned: 0,
      });
      expect(
        await backfillSyncSummaries(
          admin.db,
          { workspaceId, apply: true },
          { [SYNC_SUMMARY_CUTOVER_ENV]: "1" },
        ),
      ).toMatchObject({ rows: 0, updated: 0 });
      expect(await getSyncFloor(admin.db, workspaceId)).toBe(floorTarget);
    } finally {
      try {
        await admin.db.delete(workspaces).where(eq(workspaces.id, workspaceId));
      } finally {
        await Promise.all(handles.map((h) => h.close()));
      }
    }
  },
  120_000,
);
