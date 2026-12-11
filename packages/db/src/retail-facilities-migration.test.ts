import { newId } from "@knotworking/core";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { applyMigration, createDbBeforeMigration } from "./migration-test-utils";
import { retailRecords } from "./schema";

it("backfills retail record facilities from stock locations, flags multi-site defaults, and enforces the workspace FK", async () => {
  const tag = "0170_retail_record_facilities";
  const handle = await createDbBeforeMigration(tag);
  try {
    const [single, multi, singleMain, multiMain, outlet, locOutlet, rSingle, rOutlet, rNoLoc] = Array.from(
      { length: 9 },
      newId,
    );
    const { db } = handle;
    await db.execute(sql`insert into workspaces (id, slug, name, primary_facility_id) values
      (${single}, 'single', 'Single', ${singleMain}), (${multi}, 'multi', 'Multi', ${multiMain})`);
    await db.execute(sql`insert into facilities (id, workspace_id, code, name) values
      (${outlet}, ${multi}, 'OUTLET', 'Outlet')`);
    await db.execute(sql`insert into stock_locations (id, workspace_id, name, facility_id) values
      (${locOutlet}, ${multi}, 'Outlet Fridge', ${outlet})`);

    const reviewWithLoc = JSON.stringify({
      currency: "GBP",
      source: null,
      reason: "Spoiled",
      locationId: locOutlet,
      locationName: "Outlet Fridge",
      locationLabel: null,
      lines: [],
      errors: [],
    });
    const reviewNoLoc = JSON.stringify({
      currency: "GBP",
      source: null,
      reason: "Dropped",
      locationId: null,
      locationName: null,
      locationLabel: "Kitchen",
      lines: [],
      errors: [],
    });

    await db.execute(sql`insert into retail_records (workspace_id, id, kind, request_hash, review, movement_ids) values
      (${single}, ${rSingle}, 'waste', 'h1', ${reviewNoLoc}::jsonb, '{}'),
      (${multi}, ${rOutlet}, 'waste', 'h2', ${reviewWithLoc}::jsonb, '{}'),
      (${multi}, ${rNoLoc}, 'pos_import', 'h3', ${reviewNoLoc}::jsonb, '{}')`);

    await applyMigration(handle, tag);

    const rows = () =>
      db
        .select({
          id: retailRecords.id,
          facility: retailRecords.facilityId,
          review: retailRecords.facilityDefaulted,
        })
        .from(retailRecords);
    expect(await rows()).toEqual(
      expect.arrayContaining([
        { id: rSingle, facility: singleMain, review: false },
        { id: rOutlet, facility: outlet, review: false },
        { id: rNoLoc, facility: multiMain, review: true },
      ]),
    );

    // Trigger fills omitted facility_id from workspace primary.
    const created = newId();
    await db.execute(sql`insert into retail_records (workspace_id, id, kind, request_hash, review, movement_ids)
      values (${multi}, ${created}, 'waste', 'h4', ${reviewNoLoc}::jsonb, '{}')`);
    expect((await rows()).find((r) => r.id === created)).toEqual({
      id: created,
      facility: multiMain,
      review: false,
    });

    // Cross-workspace facility_id is rejected by the composite FK.
    await expect(
      db.execute(sql`insert into retail_records (workspace_id, id, facility_id, kind, request_hash, review, movement_ids)
        values (${single}, ${newId()}, ${outlet}, 'waste', 'h5', ${reviewNoLoc}::jsonb, '{}')`),
    ).rejects.toMatchObject({ cause: { constraint: "retail_records_workspace_facility_fk" } });
  } finally {
    await handle.close();
  }
}, 60_000);
