import { newId } from "@knotworking/core";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { applyMigration, createDbBeforeMigration } from "./migration-test-utils";
import { despatches, syncChanges } from "./schema";

it("backfills despatch facilities from unanimous lines, flags multi-site defaults, stamps sync changes, and enforces the workspace FK", async () => {
  const tag = "0168_despatch_facilities";
  const handle = await createDbBeforeMigration(tag);
  try {
    const [single, multi, singleMain, multiMain, outlet, custSingle, custMulti] = Array.from(
      { length: 7 },
      newId,
    );
    const [item, lot, locMain, locOutlet, dSingle, dOutlet, dMixed, dEmpty] = Array.from(
      { length: 8 },
      newId,
    );
    const { db } = handle;
    await db.execute(sql`insert into workspaces (id, slug, name, primary_facility_id) values
      (${single}, 'single', 'Single', ${singleMain}), (${multi}, 'multi', 'Multi', ${multiMain})`);
    await db.execute(sql`insert into facilities (id, workspace_id, code, name) values
      (${outlet}, ${multi}, 'OUTLET', 'Outlet')`);
    await db.execute(sql`insert into customers (id, workspace_id, code, name, address) values
      (${custSingle}, ${single}, 'C1', 'Cust 1', '1 High St'),
      (${custMulti}, ${multi}, 'C2', 'Cust 2', '2 High St')`);
    await db.execute(sql`insert into items (id, workspace_id, code, name, type, unit) values
      (${item}, ${multi}, 'FG1', 'Cake', 'finished', 'each')`);
    await db.execute(sql`insert into stock_lots (id, workspace_id, item_id, lot_code, received_on) values
      (${lot}, ${multi}, ${item}, 'LOT-1', '2026-01-01')`);
    await db.execute(sql`insert into stock_locations (id, workspace_id, name, facility_id) values
      (${locMain}, ${multi}, 'Main Store', ${multiMain}),
      (${locOutlet}, ${multi}, 'Outlet Store', ${outlet})`);

    const insertDespatch = (id: string, wsId: string, ref: string, custId: string) =>
      sql`(${id}, ${wsId}, ${ref}, 'confirmed', ${custId}, 'C', 'Cust', 'Addr', 'Addr', '2026-01-10')`;
    await db.execute(sql`insert into despatches
      (id, workspace_id, reference, status, customer_id, customer_code, customer_name, customer_address, delivery_address, despatched_on)
      values ${sql.join(
        [
          insertDespatch(dSingle!, single!, "DN-2026-000001", custSingle!),
          insertDespatch(dOutlet!, multi!, "DN-2026-000001", custMulti!),
          insertDespatch(dMixed!, multi!, "DN-2026-000002", custMulti!),
          insertDespatch(dEmpty!, multi!, "DN-2026-000003", custMulti!),
        ],
        sql`, `,
      )}`);

    const insertLine = (despatchId: string, locId: string) =>
      sql`(${newId()}, ${multi}, ${despatchId}, ${item}, ${lot}, ${locId}, 'FG1', 'Cake', 'LOT-1', 'Loc', 5, 'each')`;
    await db.execute(sql`insert into despatch_lines
      (id, workspace_id, despatch_id, item_id, lot_id, location_id, item_code, item_name, lot_code, location_name, quantity, item_unit)
      values ${sql.join(
        [insertLine(dOutlet!, locOutlet!), insertLine(dMixed!, locMain!), insertLine(dMixed!, locOutlet!)],
        sql`, `,
      )}`);

    await db.execute(sql`insert into sync_changes (workspace_id, entity, entity_id, action) values
      (${multi}, 'despatch', ${dOutlet}, 'upsert'),
      (${multi}, 'despatch', ${dMixed}, 'upsert')`);

    await applyMigration(handle, tag);

    const rows = () =>
      db
        .select({
          id: despatches.id,
          facility: despatches.facilityId,
          review: despatches.facilityDefaulted,
        })
        .from(despatches);
    expect(await rows()).toEqual(
      expect.arrayContaining([
        { id: dSingle, facility: singleMain, review: false },
        { id: dOutlet, facility: outlet, review: false },
        { id: dMixed, facility: multiMain, review: true },
        { id: dEmpty, facility: multiMain, review: true },
      ]),
    );

    expect(
      await db.select({ entityId: syncChanges.entityId, facility: syncChanges.facilityId }).from(syncChanges),
    ).toEqual(
      expect.arrayContaining([
        { entityId: dOutlet, facility: outlet },
        { entityId: dMixed, facility: null },
      ]),
    );

    // Trigger fills omitted facility_id from workspace primary.
    const created = newId();
    await db.execute(sql`insert into despatches
      (id, workspace_id, reference, status, customer_id, customer_code, customer_name, customer_address, delivery_address, despatched_on)
      values (${created}, ${multi}, 'DN-2026-000004', 'draft', ${custMulti}, 'C', 'Cust', 'Addr', 'Addr', '2026-01-11')`);
    expect((await rows()).find((r) => r.id === created)).toEqual({
      id: created,
      facility: multiMain,
      review: false,
    });

    // Cross-workspace facility_id is rejected by the composite FK.
    await expect(
      db.execute(sql`insert into despatches
        (id, workspace_id, facility_id, reference, status, customer_id, customer_code, customer_name, customer_address, delivery_address, despatched_on)
        values (${newId()}, ${single}, ${outlet}, 'DN-2026-000005', 'draft', ${custSingle}, 'C', 'Cust', 'Addr', 'Addr', '2026-01-11')`),
    ).rejects.toMatchObject({ cause: { constraint: "despatches_workspace_facility_fk" } });
  } finally {
    await handle.close();
  }
}, 60_000);
