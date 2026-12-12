import { newId } from "@knotworking/core";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { applyMigration, createDbBeforeMigration } from "./migration-test-utils";
import { assets, hseIncidents, hseRecords, notifications, syncChanges } from "./schema";

it("backfills assets (areas + contained), preserves group assets/HSE, backfills maintenance notifications/sync, and enforces FKs and area CHECK", async () => {
  const tag = "0171_assets_hse_facilities";
  const handle = await createDbBeforeMigration(tag);
  try {
    const [
      single,
      multi,
      singleMain,
      multiMain,
      outlet,
      userId,
      singleArea,
      singleEquip,
      singleVan,
      multiRootArea,
      multiChildArea,
      multiEquipInChild,
      multiGroupTool,
      taskId,
      notifId,
      hseRecId,
      hseIncId,
    ] = Array.from({ length: 17 }, newId);
    const { db } = handle;

    await db.execute(sql`insert into users (id, email, name) values (${userId}, 'm@test.dev', 'Manager')`);
    await db.execute(sql`insert into workspaces (id, slug, name, primary_facility_id) values
      (${single}, 'single', 'Single', ${singleMain}),
      (${multi}, 'multi', 'Multi', ${multiMain})`);
    await db.execute(sql`insert into facilities (id, workspace_id, code, name) values
      (${outlet}, ${multi}, 'OUTLET', 'Outlet')`);

    await db.execute(sql`insert into assets (id, workspace_id, kind, name, parent_area_id) values
      (${singleArea}, ${single}, 'area', 'Single Hall', null),
      (${singleEquip}, ${single}, 'equipment', 'Single Mixer', ${singleArea}),
      (${singleVan}, ${single}, 'vehicle', 'Single Van', null),
      (${multiRootArea}, ${multi}, 'area', 'Multi Bakery', null),
      (${multiChildArea}, ${multi}, 'area', 'Multi Oven Room', ${multiRootArea}),
      (${multiEquipInChild}, ${multi}, 'equipment', 'Deck Oven', ${multiChildArea}),
      (${multiGroupTool}, ${multi}, 'tool', 'Shared Caliper', null)`);

    await db.execute(sql`insert into site_maintenance_tasks (id, workspace_id, asset_id, title, frequency_every, frequency_unit)
      values (${taskId}, ${multi}, ${multiEquipInChild}, 'Inspect burner', 1, 'month')`);
    await db.execute(sql`insert into notifications (id, workspace_id, user_id, type, module, data)
      values (${notifId}, ${multi}, ${userId}, 'maintenance_due', 'maintenance', ${JSON.stringify({ title: "Deck Oven: Inspect burner", subjectId: taskId })}::jsonb)`);
    await db.execute(sql`insert into sync_changes (workspace_id, entity, entity_id, action, data) values
      (${multi}, 'asset', ${multiRootArea}, 'upsert', '{}'::jsonb),
      (${multi}, 'asset', ${multiGroupTool}, 'upsert', '{}'::jsonb),
      (${multi}, 'site_maintenance_task', ${taskId}, 'upsert', '{}'::jsonb)`);

    await db.execute(sql`insert into hse_records (id, workspace_id, title, kind) values
      (${hseRecId}, ${multi}, 'Group Risk Assessment', 'risk_assessment')`);
    await db.execute(sql`insert into hse_incidents (id, workspace_id, reference, body) values
      (${hseIncId}, ${multi}, 'HSE-000000000001', '{"kind":"near_miss","occurredOn":"2026-10-01","place":"Road","summary":"Near miss"}'::jsonb)`);

    await applyMigration(handle, tag);

    const assetRows = await db
      .select({
        id: assets.id,
        facilityId: assets.facilityId,
        defaulted: assets.facilityDefaulted,
      })
      .from(assets);
    expect(assetRows).toEqual(
      expect.arrayContaining([
        { id: singleArea, facilityId: singleMain, defaulted: false },
        { id: singleEquip, facilityId: singleMain, defaulted: false },
        { id: singleVan, facilityId: null, defaulted: false },
        { id: multiRootArea, facilityId: multiMain, defaulted: true },
        { id: multiChildArea, facilityId: multiMain, defaulted: true },
        { id: multiEquipInChild, facilityId: multiMain, defaulted: false },
        { id: multiGroupTool, facilityId: null, defaulted: false },
      ]),
    );

    const [rec] = await db.select({ facilityId: hseRecords.facilityId }).from(hseRecords);
    const [inc] = await db.select({ facilityId: hseIncidents.facilityId }).from(hseIncidents);
    expect(rec?.facilityId).toBeNull();
    expect(inc?.facilityId).toBeNull();

    const [notif] = await db.select({ facilityId: notifications.facilityId }).from(notifications);
    expect(notif?.facilityId).toBe(multiMain);

    const changes = await db
      .select({
        entity: syncChanges.entity,
        entityId: syncChanges.entityId,
        facilityId: syncChanges.facilityId,
      })
      .from(syncChanges);
    expect(changes).toEqual(
      expect.arrayContaining([
        { entity: "asset", entityId: multiRootArea, facilityId: multiMain },
        { entity: "asset", entityId: multiGroupTool, facilityId: null },
        { entity: "site_maintenance_task", entityId: taskId, facilityId: multiMain },
      ]),
    );

    // Trigger: omitted facility_id defaults areas to primary, inherits from parent area, and keeps standalone tools null.
    const [newArea, newOutletArea, newInOutlet, newStandalone] = Array.from({ length: 4 }, newId);
    await db.execute(sql`insert into assets (id, workspace_id, kind, name) values
      (${newArea}, ${multi}, 'area', 'Defaulted Area')`);
    await db.execute(sql`insert into assets (id, workspace_id, kind, name, facility_id) values
      (${newOutletArea}, ${multi}, 'area', 'Outlet Kitchen', ${outlet})`);
    await db.execute(sql`insert into assets (id, workspace_id, kind, name, parent_area_id) values
      (${newInOutlet}, ${multi}, 'equipment', 'Outlet Fryer', ${newOutletArea})`);
    await db.execute(sql`insert into assets (id, workspace_id, kind, name) values
      (${newStandalone}, ${multi}, 'vehicle', 'Fleet Van')`);

    const afterInsert = await db.select({ id: assets.id, facilityId: assets.facilityId }).from(assets);
    expect(afterInsert).toEqual(
      expect.arrayContaining([
        { id: newArea, facilityId: multiMain },
        { id: newOutletArea, facilityId: outlet },
        { id: newInOutlet, facilityId: outlet },
        { id: newStandalone, facilityId: null },
      ]),
    );

    // CHECK constraint refuses setting an area's facility_id to NULL.
    await expect(
      db.execute(sql`update assets set facility_id = null where id = ${newOutletArea}`),
    ).rejects.toMatchObject({ cause: { constraint: "assets_area_facility_chk" } });

    // Composite FKs refuse cross-workspace facility_id.
    await expect(
      db.execute(sql`insert into assets (id, workspace_id, kind, name, facility_id)
        values (${newId()}, ${single}, 'area', 'Wrong Site', ${outlet})`),
    ).rejects.toMatchObject({ cause: { constraint: "assets_workspace_facility_fk" } });
    await expect(
      db.execute(sql`insert into hse_records (id, workspace_id, title, kind, facility_id)
        values (${newId()}, ${single}, 'Wrong Site RA', 'risk_assessment', ${outlet})`),
    ).rejects.toMatchObject({ cause: { constraint: "hse_records_workspace_facility_fk" } });
    await expect(
      db.execute(sql`insert into hse_incidents (id, workspace_id, reference, body, facility_id)
        values (${newId()}, ${single}, 'HSE-WRONG', '{}'::jsonb, ${outlet})`),
    ).rejects.toMatchObject({ cause: { constraint: "hse_incidents_workspace_facility_fk" } });
  } finally {
    await handle.close();
  }
}, 60_000);
