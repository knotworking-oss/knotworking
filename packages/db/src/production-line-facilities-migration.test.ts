import { newId } from "@knotworking/core";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { applyMigration, createDbBeforeMigration } from "./migration-test-utils";
import { facilityProductionLines, productionBatches, productionLines } from "./schema";

it("carries line assignments onto lines and batches, and flags only ambiguous defaults", async () => {
  const tag = "0165_production_line_facilities";
  const handle = await createDbBeforeMigration(tag);
  try {
    const single = newId(),
      multi = newId(),
      singleMain = newId(),
      multiMain = newId(),
      outlet = newId();
    const local = newId(),
      assigned = newId(),
      defaulted = newId();
    const item = newId(),
      recipe = newId(),
      version = newId(),
      store = newId();
    const onAssigned = newId(),
      onDefaulted = newId(),
      atStore = newId(),
      nowhere = newId();
    await handle.db.execute(sql`insert into workspaces (id, slug, name, primary_facility_id) values
      (${single}, 'single', 'Single', ${singleMain}), (${multi}, 'multi', 'Multi', ${multiMain})`);
    await handle.db.execute(
      sql`insert into facilities (id, workspace_id, code, name) values (${outlet}, ${multi}, 'B', 'Outlet B')`,
    );
    await handle.db.execute(sql`insert into production_lines (id, workspace_id, name) values
      (${local}, ${single}, 'Mixer'), (${assigned}, ${multi}, 'Assigned'), (${defaulted}, ${multi}, 'Defaulted')`);
    await handle.db.execute(
      sql`insert into facility_production_lines (line_id, facility_id) values (${assigned}, ${outlet})`,
    );
    await handle.db.execute(
      sql`insert into stock_locations (id, workspace_id, facility_id, name) values (${store}, ${multi}, ${outlet}, 'Store B')`,
    );
    await handle.db.execute(
      sql`insert into items (id, workspace_id, code, name, type, unit) values (${item}, ${multi}, 'BRD', 'Bread', 'product', 'each')`,
    );
    await handle.db.execute(
      sql`insert into recipes (id, workspace_id, code, name, output_item_id) values (${recipe}, ${multi}, 'R1', 'Bread', ${item})`,
    );
    await handle.db.execute(
      sql`insert into recipe_versions (id, workspace_id, recipe_id, version_number, status, yield_quantity, yield_unit) values (${version}, ${multi}, ${recipe}, 1, 'approved', 10, 'each')`,
    );
    const batch = (id: string, code: string, line: string | null, location: string | null) =>
      sql`(${id}, ${multi}, ${code}, ${recipe}, ${version}, ${item}, '2026-01-01', ${line}, 10, ${location})`;
    await handle.db.execute(sql`insert into production_batches
      (id, workspace_id, batch_code, recipe_id, recipe_version_id, output_item_id, planned_on, line_id, planned_quantity, output_location_id)
      values ${sql.join(
        [
          batch(onAssigned, "B1", assigned, null),
          batch(onDefaulted, "B2", defaulted, store),
          batch(atStore, "B3", null, store),
          batch(nowhere, "B4", null, null),
        ],
        sql`, `,
      )}`);

    await applyMigration(handle, tag);
    expect(
      await handle.db
        .select({
          id: productionLines.id,
          site: productionLines.facilityId,
          review: productionLines.facilityDefaulted,
        })
        .from(productionLines),
    ).toEqual(
      expect.arrayContaining([
        { id: local, site: singleMain, review: false },
        { id: assigned, site: outlet, review: false },
        { id: defaulted, site: multiMain, review: true },
      ]),
    );
    // The line wins over the output location; without a line the location decides, then the primary.
    expect(
      await handle.db
        .select({ id: productionBatches.id, site: productionBatches.facilityId })
        .from(productionBatches),
    ).toEqual(
      expect.arrayContaining([
        { id: onAssigned, site: outlet },
        { id: onDefaulted, site: multiMain },
        { id: atStore, site: outlet },
        { id: nowhere, site: multiMain },
      ]),
    );

    // The legacy table still moves a line, and its batches follow it.
    await handle.db.execute(
      sql`update facility_production_lines set facility_id = ${outlet} where line_id = ${defaulted}`,
    );
    const [moved] = await handle.db
      .select({ site: productionLines.facilityId, review: productionLines.facilityDefaulted })
      .from(productionLines)
      .where(eq(productionLines.id, defaulted));
    expect(moved).toEqual({ site: outlet, review: false });
    const [follows] = await handle.db
      .select({ site: productionBatches.facilityId })
      .from(productionBatches)
      .where(eq(productionBatches.id, onDefaulted));
    expect(follows?.site).toBe(outlet);
    await handle.db.execute(sql`delete from facility_production_lines where line_id = ${defaulted}`);
    const mirror = await handle.db
      .select({ facilityId: facilityProductionLines.facilityId })
      .from(facilityProductionLines)
      .where(eq(facilityProductionLines.lineId, defaulted));
    expect(mirror).toEqual([{ facilityId: multiMain }]);

    // New rows without a facility resolve it, and a facility of another workspace is refused.
    const [created] = await handle.db
      .insert(productionLines)
      .values({ workspaceId: single, name: "New line" })
      .returning();
    expect(created?.facilityId).toBe(singleMain);
    const [planned] = await handle.db
      .insert(productionBatches)
      .values({
        workspaceId: multi,
        batchCode: "B5",
        recipeId: recipe,
        recipeVersionId: version,
        outputItemId: item,
        plannedOn: "2026-01-02",
        lineId: assigned,
        plannedQuantity: 1,
      })
      .returning();
    expect(planned?.facilityId).toBe(outlet);
    await expect(
      handle.db.insert(productionLines).values({ workspaceId: single, facilityId: outlet, name: "Foreign" }),
    ).rejects.toThrow();
  } finally {
    await handle.close();
  }
});
