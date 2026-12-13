import { newId } from "@knotworking/core";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { migrateDb } from "./migrate";
import { createDbBeforeMigration } from "./migration-test-utils";
import { privacyMaintenanceRuns } from "./schema";

it("starts existing workspaces with no privacy maintenance run, removed with the workspace", async () => {
  const handle = await createDbBeforeMigration("0179_privacy_maintenance_runs");
  try {
    const { db } = handle;
    const workspaceId = newId();
    await db.execute(
      sql`insert into workspaces (id, slug, name) values (${workspaceId}, 'legacy-privacy', 'Legacy')`,
    );
    await migrateDb(handle);

    expect(await db.select().from(privacyMaintenanceRuns)).toEqual([]);
    await db.insert(privacyMaintenanceRuns).values({ workspaceId, lastRunAt: new Date() });
    expect(
      await db
        .select()
        .from(privacyMaintenanceRuns)
        .where(eq(privacyMaintenanceRuns.workspaceId, workspaceId)),
    ).toEqual([
      expect.objectContaining({
        lastSuccessAt: null,
        lastFailureAt: null,
        drained: true,
        visitsDeleted: 0,
        candidatesAnonymised: 0,
      }),
    ]);
    await db.execute(sql`delete from workspaces where id = ${workspaceId}`);
    expect(await db.select().from(privacyMaintenanceRuns)).toEqual([]);
    // Re-running the migrations changes nothing.
    await migrateDb(handle);
  } finally {
    await handle.close();
  }
}, 60_000);
