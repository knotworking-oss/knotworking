import { newId } from "@knotworking/core";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { applyMigration, createDbBeforeMigration } from "./migration-test-utils";

type Row = Record<string, unknown>;
const rows = async (
  handle: Awaited<ReturnType<typeof createDbBeforeMigration>>,
  query: ReturnType<typeof sql>,
) => ((await handle.db.execute(query)) as { rows: Row[] }).rows;

it("gives food safety records a facility: group plans cover every facility, records from their anchor or the primary", async () => {
  const tag = "0172_food_safety_facilities";
  const handle = await createDbBeforeMigration(tag);
  try {
    const [
      single,
      multi,
      singleMain,
      multiMain,
      outlet,
      userId,
      outletArea,
      planSingle,
      planMulti,
      signoffSingle,
      signoffMulti,
      unitAtOutlet,
      unitNoArea,
      dayMulti,
    ] = Array.from({ length: 14 }, newId);
    const { db } = handle;

    await db.execute(sql`insert into users (id, email, name) values (${userId}, 'q@test.dev', 'Quality')`);
    await db.execute(sql`insert into workspaces (id, slug, name, primary_facility_id) values
      (${single}, 'single', 'Single', ${singleMain}),
      (${multi}, 'multi', 'Multi', ${multiMain})`);
    await db.execute(sql`insert into facilities (id, workspace_id, code, name) values
      (${outlet}, ${multi}, 'OUTLET', 'Outlet')`);
    await db.execute(sql`insert into assets (id, workspace_id, kind, name, facility_id) values
      (${outletArea}, ${multi}, 'area', 'Outlet kitchen', ${outlet})`);

    await db.execute(sql`insert into haccp_plans (id, workspace_id, code, name) values
      (${planSingle}, ${single}, 'P-1', 'Single plan'),
      (${planMulti}, ${multi}, 'P-2', 'Shared plan')`);
    await db.execute(sql`insert into haccp_day_signoffs
      (id, workspace_id, plan_id, day, signed_by, check_count, deviation_count) values
      (${signoffSingle}, ${single}, ${planSingle}, '2026-11-01', ${userId}, 3, 0),
      (${signoffMulti}, ${multi}, ${planMulti}, '2026-11-01', ${userId}, 5, 1)`);
    await db.execute(sql`insert into site_storage_units
      (id, workspace_id, name, kind, area_id, reading_every, reading_unit) values
      (${unitAtOutlet}, ${multi}, 'Outlet chiller', 'chiller', ${outletArea}, 4, 'hour'),
      (${unitNoArea}, ${multi}, 'Main freezer', 'freezer', null, 4, 'hour')`);
    await db.execute(sql`insert into kitchen_days (id, workspace_id, day) values
      (${dayMulti}, ${multi}, '2026-11-01')`);

    await applyMigration(handle, tag);

    // Existing plans become group plans covering every active facility of their workspace.
    const plans = await rows(
      handle,
      sql`select id, facility_id, covered_facility_ids from haccp_plans order by code`,
    );
    expect(plans[0]).toMatchObject({ id: planSingle, facility_id: null });
    expect(plans[0]!.covered_facility_ids).toEqual([singleMain]);
    expect(plans[1]).toMatchObject({ id: planMulti, facility_id: null });
    expect([...(plans[1]!.covered_facility_ids as string[])].sort()).toEqual([multiMain, outlet].sort());

    // A day sign-off goes to a plan's only facility; otherwise the primary, flagged for review.
    const signoffs = await rows(
      handle,
      sql`select id, facility_id, facility_defaulted from haccp_day_signoffs`,
    );
    expect(signoffs).toEqual(
      expect.arrayContaining([
        { id: signoffSingle, facility_id: singleMain, facility_defaulted: false },
        { id: signoffMulti, facility_id: multiMain, facility_defaulted: true },
      ]),
    );

    // A storage unit takes its area's facility; with no area, the primary (flagged).
    const units = await rows(handle, sql`select id, facility_id, facility_defaulted from site_storage_units`);
    expect(units).toEqual(
      expect.arrayContaining([
        { id: unitAtOutlet, facility_id: outlet, facility_defaulted: false },
        { id: unitNoArea, facility_id: multiMain, facility_defaulted: true },
      ]),
    );

    // One kitchen diary per outlet per day: the same day at another outlet is a new diary.
    const [day] = await rows(handle, sql`select facility_id, facility_defaulted from kitchen_days`);
    expect(day).toEqual({ facility_id: multiMain, facility_defaulted: true });
    await db.execute(sql`insert into kitchen_days (id, workspace_id, facility_id, day) values
      (${newId()}, ${multi}, ${outlet}, '2026-11-01')`);
    await expect(
      db.execute(sql`insert into kitchen_days (id, workspace_id, facility_id, day) values
        (${newId()}, ${multi}, ${outlet}, '2026-11-01')`),
    ).rejects.toMatchObject({ cause: { constraint: "kitchen_days_workspace_facility_day_key" } });

    // One day sign-off per plan, facility and day: the shared plan's other outlet signs its own.
    await db.execute(sql`insert into haccp_day_signoffs
      (id, workspace_id, facility_id, plan_id, day, signed_by, check_count, deviation_count) values
      (${newId()}, ${multi}, ${outlet}, ${planMulti}, '2026-11-01', ${userId}, 2, 0)`);
    await expect(
      db.execute(sql`insert into haccp_day_signoffs
        (id, workspace_id, facility_id, plan_id, day, signed_by, check_count, deviation_count) values
        (${newId()}, ${multi}, ${outlet}, ${planMulti}, '2026-11-01', ${userId}, 2, 0)`),
    ).rejects.toMatchObject({ cause: { constraint: "haccp_day_signoffs_plan_facility_day_key" } });

    // New rows without a facility default to the primary (the trigger).
    const fresh = newId();
    await db.execute(sql`insert into site_storage_units
      (id, workspace_id, name, kind, reading_every, reading_unit) values
      (${fresh}, ${multi}, 'Ambient store', 'ambient', 1, 'day')`);
    const [created] = await rows(handle, sql`select facility_id from site_storage_units where id = ${fresh}`);
    expect(created).toEqual({ facility_id: multiMain });

    // Composite FKs refuse another workspace's facility.
    await expect(
      db.execute(sql`insert into site_storage_units
        (id, workspace_id, facility_id, name, kind, reading_every, reading_unit) values
        (${newId()}, ${single}, ${outlet}, 'Wrong site', 'chiller', 1, 'day')`),
    ).rejects.toMatchObject({ cause: { constraint: "site_storage_units_workspace_facility_fk" } });
    await expect(
      db.execute(sql`update haccp_plans set facility_id = ${outlet} where id = ${planSingle}`),
    ).rejects.toMatchObject({ cause: { constraint: "haccp_plans_workspace_facility_fk" } });
  } finally {
    await handle.close();
  }
}, 60_000);
