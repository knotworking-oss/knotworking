import { newId } from "@knotworking/core";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { applyMigration, createDbBeforeMigration } from "./migration-test-utils";
import { demandHistory, demandLines, syncChanges } from "./schema";

it("adds optional facility labels to demand lines and history while keeping unlabelled rows valid and unstamped", async () => {
  const tag = "0169_demand_facility_labels";
  const handle = await createDbBeforeMigration(tag);
  try {
    const [wsA, wsB, mainA, mainB, outletA, itemA, lineA, histA] = Array.from({ length: 8 }, newId);
    const { db } = handle;
    await db.execute(sql`insert into workspaces (id, slug, name, primary_facility_id) values
      (${wsA}, 'ws-a', 'Workspace A', ${mainA}),
      (${wsB}, 'ws-b', 'Workspace B', ${mainB})`);
    await db.execute(sql`insert into facilities (id, workspace_id, code, name) values
      (${outletA}, ${wsA}, 'OUTLET', 'Outlet A')`);
    await db.execute(sql`insert into items (id, workspace_id, code, name, type, unit) values
      (${itemA}, ${wsA}, 'CAKE-1', 'Cake', 'finished', 'each')`);
    await db.execute(sql`insert into demand_lines
      (id, workspace_id, item_id, period_start, customer, quantity, source)
      values (${lineA}, ${wsA}, ${itemA}, '2026-11-09', 'Tesco', 100, 'manual')`);
    await db.execute(sql`insert into demand_history
      (id, workspace_id, line_id, item_id, period_start, customer, action, quantity, source)
      values (${histA}, ${wsA}, ${lineA}, ${itemA}, '2026-11-09', 'Tesco', 'create', 100, 'manual')`);
    await db.execute(sql`insert into sync_changes (workspace_id, entity, entity_id, action) values
      (${wsA}, 'demand_line', ${lineA}, 'upsert')`);

    await applyMigration(handle, tag);

    // Existing unlabelled rows stay null and valid, and sync changes remain unstamped.
    expect(
      await db.select({ id: demandLines.id, facilityId: demandLines.facilityId }).from(demandLines),
    ).toEqual([{ id: lineA, facilityId: null }]);
    expect(
      await db.select({ id: demandHistory.id, facilityId: demandHistory.facilityId }).from(demandHistory),
    ).toEqual([{ id: histA, facilityId: null }]);
    expect(
      await db
        .select({ entityId: syncChanges.entityId, facilityId: syncChanges.facilityId })
        .from(syncChanges),
    ).toEqual([{ entityId: lineA, facilityId: null }]);

    // The same item, week and customer can coexist across unlabelled and distinct facility labels.
    const lineMain = newId();
    const lineOutlet = newId();
    await db.execute(sql`insert into demand_lines
      (id, workspace_id, item_id, period_start, customer, facility_id, quantity, source)
      values
        (${lineMain}, ${wsA}, ${itemA}, '2026-11-09', 'Tesco', ${mainA}, 40, 'manual'),
        (${lineOutlet}, ${wsA}, ${itemA}, '2026-11-09', 'Tesco', ${outletA}, 60, 'manual')`);
    expect(
      await db.select({ id: demandLines.id, facilityId: demandLines.facilityId }).from(demandLines),
    ).toEqual(
      expect.arrayContaining([
        { id: lineA, facilityId: null },
        { id: lineMain, facilityId: mainA },
        { id: lineOutlet, facilityId: outletA },
      ]),
    );

    // Duplicate unlabelled or duplicate same-facility lines are rejected by demand_lines_key.
    await expect(
      db.execute(sql`insert into demand_lines
        (id, workspace_id, item_id, period_start, customer, quantity, source)
        values (${newId()}, ${wsA}, ${itemA}, '2026-11-09', 'tesco', 10, 'manual')`),
    ).rejects.toMatchObject({ cause: { constraint: "demand_lines_key" } });
    await expect(
      db.execute(sql`insert into demand_lines
        (id, workspace_id, item_id, period_start, customer, facility_id, quantity, source)
        values (${newId()}, ${wsA}, ${itemA}, '2026-11-09', 'TESCO', ${outletA}, 10, 'manual')`),
    ).rejects.toMatchObject({ cause: { constraint: "demand_lines_key" } });

    // Cross-workspace facility_id is rejected on both demand_lines and demand_history.
    await expect(
      db.execute(sql`insert into demand_lines
        (id, workspace_id, item_id, period_start, customer, facility_id, quantity, source)
        values (${newId()}, ${wsA}, ${itemA}, '2026-11-16', null, ${mainB}, 10, 'manual')`),
    ).rejects.toMatchObject({ cause: { constraint: "demand_lines_workspace_facility_fk" } });
    await expect(
      db.execute(sql`insert into demand_history
        (id, workspace_id, line_id, item_id, period_start, customer, facility_id, action, quantity, source)
        values (${newId()}, ${wsA}, ${lineA}, ${itemA}, '2026-11-09', 'Tesco', ${mainB}, 'update', 90, 'manual')`),
    ).rejects.toMatchObject({ cause: { constraint: "demand_history_workspace_facility_fk" } });
  } finally {
    await handle.close();
  }
}, 60_000);
