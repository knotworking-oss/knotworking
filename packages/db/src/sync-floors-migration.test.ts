import { newId } from "@knotworking/core";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { migrateDb } from "./migrate";
import { createDbBeforeMigration } from "./migration-test-utils";
import { getChangesAfter, getLatestCursor, getSyncFloor } from "./sync";
import { syncFloors } from "./schema";

it("treats an existing installation's sync log as unpruned (floor 0)", async () => {
  const handle = await createDbBeforeMigration("0178_sync_floors");
  try {
    const { db } = handle;
    const workspaceId = newId();
    await db.execute(
      sql`insert into workspaces (id, slug, name) values (${workspaceId}, 'legacy-sync', 'Legacy')`,
    );
    for (const action of ["upsert", "upsert", "delete"]) {
      await db.execute(sql`
        insert into sync_changes (workspace_id, entity, entity_id, action, data, created_at)
        values (${workspaceId}, 'label', ${newId()}, ${action},
                ${action === "delete" ? null : JSON.stringify({ name: "Synthetic" })}::jsonb, now() - interval '400 days')
      `);
    }
    await migrateDb(handle);

    expect(await db.select().from(syncFloors)).toEqual([]);
    expect(await getSyncFloor(db, workspaceId)).toBe(0n);
    const page = await getChangesAfter(db, workspaceId, 0n, 500);
    expect(page.changes.map((c) => c.action)).toEqual(["upsert", "upsert", "delete"]);
    expect(await getLatestCursor(db, workspaceId)).toBe(page.cursor);
    // Re-running the migrations leaves everything as it was.
    await migrateDb(handle);
    expect(await getChangesAfter(db, workspaceId, 0n, 500)).toEqual(page);
  } finally {
    await handle.close();
  }
}, 60_000);
