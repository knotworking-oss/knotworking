import { newId } from "@knotworking/core";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { applyMigration, createDbBeforeMigration } from "./migration-test-utils";
import { syncChanges, workCentres } from "./schema";

it("uses unambiguous job-card evidence, flags other multi-site defaults, and enforces the workspace facility", async () => {
  const tag = "0167_routing_work_centre_facilities";
  const handle = await createDbBeforeMigration(tag);
  try {
    const [single, multi, singleMain, multiMain, outlet, solo, inferred, mixed, unused] = Array.from(
      { length: 9 },
      newId,
    );
    const [item, recipe, recipeVersion, routing, version, op, atMain, atOutlet, cancelled, inferredCard] =
      Array.from({ length: 10 }, newId);
    const { db } = handle;
    await db.execute(sql`insert into workspaces (id, slug, name, primary_facility_id) values
      (${single}, 'single', 'Single', ${singleMain}), (${multi}, 'multi', 'Multi', ${multiMain})`);
    await db.execute(sql`insert into facilities (id, workspace_id, code, name) values
      (${outlet}, ${multi}, 'OUTLET', 'Outlet')`);
    await db.execute(sql`insert into work_centres (id, workspace_id, code, name) values
      (${solo}, ${single}, 'SOLO', 'Solo'), (${inferred}, ${multi}, 'INFER', 'Inferred'),
      (${mixed}, ${multi}, 'MIXED', 'Mixed'), (${unused}, ${multi}, 'UNUSED', 'Unused')`);
    await db.execute(sql`insert into items (id, workspace_id, code, name, type, unit)
      values (${item}, ${multi}, 'ITEM', 'Item', 'finished', 'each')`);
    await db.execute(sql`insert into recipes (id, workspace_id, code, name, output_item_id)
      values (${recipe}, ${multi}, 'BOM', 'BOM', ${item})`);
    await db.execute(sql`insert into recipe_versions (id, workspace_id, recipe_id, version_number, status, yield_quantity, yield_unit)
      values (${recipeVersion}, ${multi}, ${recipe}, 1, 'approved', 1, 'each')`);
    await db.execute(sql`insert into routings (id, workspace_id, code, name, recipe_id)
      values (${routing}, ${multi}, 'METHOD', 'Method', ${recipe})`);
    await db.execute(sql`insert into routing_versions (id, workspace_id, routing_id, version_number, status)
      values (${version}, ${multi}, ${routing}, 1, 'approved')`);
    await db.execute(sql`insert into routing_operations (id, workspace_id, version_id, position, name, work_centre_id)
      values (${op}, ${multi}, ${version}, 1, 'Make', ${inferred})`);
    const batch = (id: string, code: string, facilityId: string, status: string) =>
      sql`(${id}, ${multi}, ${code}, ${recipe}, ${recipeVersion}, ${item}, '2026-01-01', 1, ${facilityId}, ${status})`;
    await db.execute(sql`insert into production_batches
      (id, workspace_id, batch_code, recipe_id, recipe_version_id, output_item_id, planned_on, planned_quantity, facility_id, status)
      values ${sql.join(
        [
          batch(atMain!, "B1", multiMain!, "planned"),
          batch(atOutlet!, "B2", outlet!, "completed"),
          batch(cancelled!, "B3", multiMain!, "cancelled"),
        ],
        sql`, `,
      )}`);
    const card = (id: string, batchId: string, centreId: string, position: number, status: string) =>
      sql`(${id}, ${multi}, ${batchId}, ${version}, ${op}, ${position}, 'Make', ${centreId}, 1, ${status})`;
    await db.execute(sql`insert into job_cards
      (id, workspace_id, batch_id, routing_version_id, operation_id, position, name, work_centre_id, planned_quantity, status)
      values ${sql.join(
        [
          card(inferredCard!, atOutlet!, inferred!, 1, "completed"),
          card(newId(), atMain!, inferred!, 1, "cancelled"),
          card(newId(), cancelled!, inferred!, 1, "pending"),
          card(newId(), atMain!, mixed!, 1, "pending"),
          card(newId(), atOutlet!, mixed!, 2, "completed"),
        ],
        sql`, `,
      )}`);
    await db.execute(sql`insert into sync_changes (workspace_id, entity, entity_id, action) values
      (${multi}, 'work_centre', ${inferred}, 'upsert'), (${multi}, 'job_card', ${inferredCard}, 'upsert'),
      (${multi}, 'routing_operation', ${op}, 'upsert')`);

    await applyMigration(handle, tag);

    const centres = () =>
      db
        .select({
          id: workCentres.id,
          facility: workCentres.facilityId,
          review: workCentres.facilityDefaulted,
        })
        .from(workCentres);
    expect(await centres()).toEqual(
      expect.arrayContaining([
        { id: solo, facility: singleMain, review: false },
        { id: inferred, facility: outlet, review: false },
        { id: mixed, facility: multiMain, review: true },
        { id: unused, facility: multiMain, review: true },
      ]),
    );
    expect(
      await db.select({ entity: syncChanges.entity, facility: syncChanges.facilityId }).from(syncChanges),
    ).toEqual(
      expect.arrayContaining([
        { entity: "work_centre", facility: outlet },
        { entity: "job_card", facility: outlet },
        { entity: "routing_operation", facility: null },
      ]),
    );

    const created = newId();
    await db.execute(sql`insert into work_centres (id, workspace_id, code, name)
      values (${created}, ${multi}, 'NEW', 'New')`);
    expect((await centres()).find((centre) => centre.id === created)).toEqual({
      id: created,
      facility: multiMain,
      review: false,
    });
    await expect(
      db.execute(sql`insert into work_centres (id, workspace_id, code, name, facility_id)
      values (${newId()}, ${single}, 'INVALID', 'Invalid', ${outlet})`),
    ).rejects.toMatchObject({ cause: { constraint: "work_centres_workspace_facility_fk" } });
  } finally {
    await handle.close();
  }
}, 60_000);
