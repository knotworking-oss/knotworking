import { newId } from "@knotworking/core";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { applyMigration, createDbBeforeMigration } from "./migration-test-utils";
import { facilityStockLocations, stockLocations } from "./schema";

it("preserves assignments and flags only ambiguous defaults for admin review", async () => {
  const tag = "0164_stock_location_facilities";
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
    await handle.db.execute(sql`insert into workspaces (id, slug, name, primary_facility_id) values
      (${single}, 'single', 'Single', ${singleMain}), (${multi}, 'multi', 'Multi', ${multiMain})`);
    await handle.db.execute(
      sql`insert into facilities (id, workspace_id, code, name) values (${outlet}, ${multi}, 'B', 'Outlet B')`,
    );
    await handle.db.execute(sql`insert into stock_locations (id, workspace_id, name) values
      (${local}, ${single}, 'Store'), (${assigned}, ${multi}, 'Assigned'), (${defaulted}, ${multi}, 'Defaulted')`);
    await handle.db.execute(
      sql`insert into facility_stock_locations (location_id, facility_id) values (${assigned}, ${outlet})`,
    );

    await applyMigration(handle, tag);
    expect(
      await handle.db
        .select({
          id: stockLocations.id,
          site: stockLocations.facilityId,
          review: stockLocations.facilityDefaulted,
        })
        .from(stockLocations),
    ).toEqual(
      expect.arrayContaining([
        { id: local, site: singleMain, review: false },
        { id: assigned, site: outlet, review: false },
        { id: defaulted, site: multiMain, review: true },
      ]),
    );
    await handle.db.execute(
      sql`update facility_stock_locations set facility_id = ${outlet} where location_id = ${defaulted}`,
    );
    await handle.db.execute(sql`delete from facility_stock_locations where location_id = ${defaulted}`);
    const mirror = await handle.db
      .select({ facilityId: facilityStockLocations.facilityId })
      .from(facilityStockLocations)
      .innerJoin(stockLocations, eq(stockLocations.id, facilityStockLocations.locationId))
      .where(eq(stockLocations.id, defaulted));
    expect(mirror).toEqual([{ facilityId: multiMain }]);
    const [created] = await handle.db
      .insert(stockLocations)
      .values({ workspaceId: single, name: "New store" })
      .returning();
    expect(created?.facilityId).toBe(singleMain);
    await expect(
      handle.db.insert(stockLocations).values({ workspaceId: single, facilityId: outlet, name: "Foreign" }),
    ).rejects.toThrow();
  } finally {
    await handle.close();
  }
});
