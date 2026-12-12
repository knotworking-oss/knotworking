import { newId } from "@knotworking/core";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { applyMigration, createDbBeforeMigration } from "./migration-test-utils";
import { testingSamples, testingSamplingPoints } from "./schema";

it("backfills existing tests and derives new sample facilities within the workspace", async () => {
  const tag = "0173_testing_defence_menu_facilities";
  const handle = await createDbBeforeMigration(tag);
  try {
    const { db } = handle;
    const ws = newId(),
      other = newId(),
      main = newId(),
      remote = newId(),
      outlet = newId(),
      point = newId();
    await db.execute(sql`insert into workspaces (id,slug,name,primary_facility_id) values
    (${ws},'lab','Lab',${main}),(${other},'other','Other',${remote})`);
    await db.execute(sql`insert into testing_sampling_points (id,workspace_id,code,name,kind)
    values (${point},${ws},'W1','Water','water')`);
    await db.execute(sql`insert into testing_samples (id,workspace_id,reference,subject,sampling_point_id,sampled_on)
    values (${newId()},${ws},'S1','point',${point},'2026-01-05')`);
    await applyMigration(handle, tag);
    expect(await db.select({ f: testingSamplingPoints.facilityId }).from(testingSamplingPoints)).toEqual([
      { f: main },
    ]);
    expect(await db.select({ f: testingSamples.facilityId }).from(testingSamples)).toEqual([{ f: main }]);
    await db.execute(
      sql`insert into facilities (id,workspace_id,code,name) values (${outlet},${ws},'WEST','West')`,
    );
    const [west] = await db
      .insert(testingSamplingPoints)
      .values({ workspaceId: ws, code: "W2", name: "West tap", kind: "water", facilityId: outlet })
      .returning();
    const [sample] = await db
      .insert(testingSamples)
      .values({
        workspaceId: ws,
        reference: "S2",
        subject: "point",
        samplingPointId: west!.id,
        sampledOn: "2026-01-06",
      })
      .returning();
    expect(sample!.facilityId).toBe(outlet);
    await expect(
      db
        .insert(testingSamplingPoints)
        .values({ workspaceId: ws, code: "W3", name: "Other", kind: "water", facilityId: remote }),
    ).rejects.toMatchObject({ cause: { constraint: "testing_sampling_points_workspace_facility_fk" } });
  } finally {
    await handle.close();
  }
}, 60000);
