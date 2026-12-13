import { newId } from "@knotworking/core";
import {
  createDb,
  getChangesAfter,
  getLatestCursor,
  getSyncFloor,
  lockWorkspaceLog,
  migrateDb,
  pruneSyncHistory,
  recordChanges,
  syncChanges,
  workspaces,
  type DbHandle,
} from "@knotworking/db";
import { asc, eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";

const url = process.env.TEST_POSTGRES_URL;
const cutoff = () => new Date(Date.now() - 30 * 86_400_000);

/** One synthetic label change in its own transaction; returns its cursor. */
const write = (handle: DbHandle, workspaceId: string) =>
  handle.db.transaction(async (tx) => {
    const id = newId();
    return recordChanges(tx, workspaceId, null, [
      { entity: "label", entityId: id, action: "upsert", data: { id, name: "Synthetic" } },
    ]);
  });

async function withWorkspace(run: (a: DbHandle, b: DbHandle, workspaceId: string) => Promise<void>) {
  const first = createDb(url);
  const second = createDb(url);
  const workspaceId = newId();
  try {
    await migrateDb(first);
    await first.db
      .insert(workspaces)
      .values({ id: workspaceId, slug: `retention-${workspaceId.slice(-12)}`, name: "Retention" });
    await run(first, second, workspaceId);
  } finally {
    try {
      await first.db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  }
}

const ageAll = (handle: DbHandle, workspaceId: string) =>
  handle.db
    .update(syncChanges)
    .set({ createdAt: sql`now() - interval '400 days'` })
    .where(eq(syncChanges.workspaceId, workspaceId));

it.skipIf(!url)(
  "prunes beside concurrent writers without losing or exposing a gap",
  async () => {
    await withWorkspace(async (first, second, workspaceId) => {
      for (let i = 0; i < 40; i++) await write(first, workspaceId);
      await ageAll(first, workspaceId);

      // A writer holds the workspace lock: pruning waits, then must keep the writer's row.
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const hasLock = new Promise<void>((resolve) => (locked = resolve));
      const writer = second.db.transaction(async (tx) => {
        await lockWorkspaceLog(tx, workspaceId);
        locked();
        await held;
        const id = newId();
        return recordChanges(tx, workspaceId, null, [
          { entity: "label", entityId: id, action: "upsert", data: { id, name: "Late" } },
        ]);
      });
      await hasLock;
      const pruning = pruneSyncHistory(first.db, {
        olderThan: cutoff(),
        apply: true,
        batchSize: 7,
        workspaceId,
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      release();
      const late = await writer;
      // More writers while pruning continues.
      const more = await Promise.all(Array.from({ length: 10 }, () => write(second, workspaceId)));
      await pruning;

      const floor = await getSyncFloor(first.db, workspaceId);
      const left = (
        await first.db
          .select({ id: syncChanges.id })
          .from(syncChanges)
          .where(eq(syncChanges.workspaceId, workspaceId))
          .orderBy(asc(syncChanges.id))
      ).map((r) => r.id);
      // Only aged rows went; every concurrent write survives, and nothing at or below the floor does.
      expect(left).toEqual(expect.arrayContaining([late, ...more]));
      expect(left.every((id) => id > floor)).toBe(true);
      const page = await getChangesAfter(second.db, workspaceId, floor, 1000);
      expect(page.changes.map((c) => BigInt(c.id))).toEqual(left);
      expect(await getLatestCursor(first.db, workspaceId)).toBe(left.at(-1)!.toString());
    });
  },
  60_000,
);

it.skipIf(!url)(
  "a repeatable-read reader sees the floor and the rows from one snapshot",
  async () => {
    await withWorkspace(async (first, second, workspaceId) => {
      for (let i = 0; i < 10; i++) await write(first, workspaceId);
      await ageAll(first, workspaceId);
      let prune!: () => void;
      const pruneNow = new Promise<void>((resolve) => (prune = resolve));
      let read!: () => void;
      const readAgain = new Promise<void>((resolve) => (read = resolve));
      const reader = second.db.transaction(
        async (tx) => {
          const before = await getChangesAfter(tx, workspaceId, 0n, 1000);
          prune();
          await readAgain;
          // Pruned and committed meanwhile, but this snapshot still has floor 0 and every row.
          const after = await getChangesAfter(tx, workspaceId, 0n, 1000);
          return { before, after };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
      await pruneNow;
      expect(
        await pruneSyncHistory(first.db, { olderThan: cutoff(), apply: true, workspaceId }),
      ).toMatchObject({ pruned: 9 });
      read();
      const { before, after } = await reader;
      expect(after).toEqual(before);
      expect(before.changes).toHaveLength(10);
      // A new snapshot sees the new floor and refuses the old cursor.
      await expect(getChangesAfter(second.db, workspaceId, 0n, 1000)).rejects.toThrow("bootstrap again");
    });
  },
  60_000,
);
