import { moduleIds, todayInZone } from "@knotworking/core";
import { workspaces } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sweepDueNotifications } from "./services/notification-sweep";
import { addHaccpAsset, makeApp, signIn, type TestCtx } from "./test-utils";

const WS = "/v1/workspaces/acme";

describe("assets and maintenance facility access, time zones and notifications", () => {
  let ctx: TestCtx;
  let owner: string;
  let ownerId: string;
  let marcus: string;
  let marcusId: string;
  let priya: string;
  let priyaId: string;
  let workspaceId: string;
  let siteA: string;
  let siteB: string;
  let siteArchived: string;
  let areaA: string;
  let childAreaA: string;
  let areaB: string;
  let areaArchived: string;
  let equipA: string;
  let equipB: string;
  let equipArchived: string;
  let groupVan: string;

  const call = (method: string, path: string, json?: unknown, cookie = owner) =>
    ctx.req(`${WS}${path}`, { method, json, cookie });

  async function ok(resPromise: ReturnType<typeof call>, status = 200) {
    const res = await resPromise;
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(status);
    return body;
  }

  async function fail(resPromise: ReturnType<typeof call>, status: number, code?: string) {
    const res = await resPromise;
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(status);
    if (code) expect(body.error?.code).toBe(code);
    return body;
  }

  async function setScope(
    userId: string,
    scope: "all" | "selected",
    facilities: { facilityId: string; cap: "full" | "read" }[] = [],
  ) {
    await ok(call("PUT", `/members/${userId}/facility-access`, { scope, facilities }));
  }

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    const adaRes = await signIn(ctx, "ada@knotworking.dev");
    owner = adaRes.cookie;
    ownerId = adaRes.body.user.id;
    const marcusRes = await signIn(ctx, "marcus@knotworking.dev");
    marcus = marcusRes.cookie;
    marcusId = marcusRes.body.user.id;
    const priyaRes = await signIn(ctx, "priya@knotworking.dev");
    priya = priyaRes.cookie;
    priyaId = priyaRes.body.user.id;

    const [ws] = await ctx.handle.db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.slug, "acme"));
    workspaceId = ws!.id;

    for (const userId of [marcusId, priyaId]) {
      for (const mod of ["assets", "maintenance", "haccp", "site"]) {
        await ok(call("PUT", `/members/${userId}/module-access/${mod}`, { level: "manage" }));
      }
    }

    const list = await ok(call("GET", "/facilities"));
    siteA = list.facilities[0].id;
    siteB = (await ok(call("POST", "/facilities", { code: "SITE-B", name: "Site B" }), 201)).id;
    siteArchived = (await ok(call("POST", "/facilities", { code: "SITE-ARC", name: "Archived Site" }), 201))
      .id;

    areaA = (await ok(call("POST", "/assets", { kind: "area", name: "Bakery A", facilityId: siteA }), 201))
      .id;
    childAreaA = (
      await ok(call("POST", "/assets", { kind: "area", name: "Oven Room A", parentAreaId: areaA }), 201)
    ).id;
    areaB = (await ok(call("POST", "/assets", { kind: "area", name: "Bakery B", facilityId: siteB }), 201))
      .id;
    areaArchived = (
      await ok(call("POST", "/assets", { kind: "area", name: "Old Bakery", facilityId: siteArchived }), 201)
    ).id;

    equipA = (
      await ok(call("POST", "/assets", { kind: "equipment", name: "Mixer A", parentAreaId: childAreaA }), 201)
    ).id;
    equipB = (
      await ok(call("POST", "/assets", { kind: "equipment", name: "Mixer B", parentAreaId: areaB }), 201)
    ).id;
    equipArchived = (
      await ok(
        call("POST", "/assets", { kind: "equipment", name: "Old Mixer", parentAreaId: areaArchived }),
        201,
      )
    ).id;
    groupVan = (await ok(call("POST", "/assets", { kind: "vehicle", name: "Shared Van" }), 201)).id;

    await ok(call("PATCH", `/facilities/${siteArchived}`, { status: "archived" }));
    await setScope(marcusId, "selected", [{ facilityId: siteA, cap: "full" }]);
    await setScope(priyaId, "selected", [{ facilityId: siteB, cap: "full" }]);
  }, 60_000);

  afterAll(() => ctx?.handle.close());

  it("scopes areas (required), contained assets (matching area) and group-owned assets (optional)", async () => {
    // Child area and contained asset inherited their parent area's facility.
    expect((await ok(call("GET", `/assets/${childAreaA}`))).facilityId).toBe(siteA);
    expect((await ok(call("GET", `/assets/${equipA}`))).facilityId).toBe(siteA);
    expect((await ok(call("GET", `/assets/${groupVan}`))).facilityId).toBeNull();

    // Mismatched facility vs parentAreaId is refused.
    await fail(
      call("POST", "/assets", { kind: "area", name: "Bad Child", parentAreaId: areaA, facilityId: siteB }),
      400,
      "facility_mismatch",
    );
    await fail(
      call("POST", "/assets", {
        kind: "equipment",
        name: "Bad Equip",
        parentAreaId: areaA,
        facilityId: null,
      }),
      400,
      "facility_mismatch",
    );
    // Area cannot be created with facilityId: null.
    await fail(call("POST", "/assets", { kind: "area", name: "Group Area", facilityId: null }), 400);

    // Marcus (Site A) sees Site A + groupVan, never Site B.
    const marcusList = await ok(call("GET", "/assets", undefined, marcus));
    const marcusIds = marcusList.assets.map((a: { id: string }) => a.id);
    expect(marcusIds).toEqual(expect.arrayContaining([areaA, childAreaA, equipA, groupVan]));
    expect(marcusIds).not.toContain(areaB);
    expect(marcusIds).not.toContain(equipB);

    // Direct GET / PATCH / archive on Site B returns 404 to Marcus.
    await fail(call("GET", `/assets/${areaB}`, undefined, marcus), 404);
    await fail(call("PATCH", `/assets/${equipB}`, { name: "Hacked" }, marcus), 404);
    await fail(call("POST", `/assets/${equipB}/archive`, undefined, marcus), 404);

    const siteAreas = await ok(call("GET", "/site/areas", undefined, marcus));
    expect(siteAreas.areas.map((row: { id: string }) => row.id)).toContain(areaA);
    expect(siteAreas.areas.map((row: { id: string }) => row.id)).not.toContain(areaB);

    const probe = await addHaccpAsset(call, {
      kind: "equipment",
      name: "B probe",
      facilityId: siteB,
      calibrationFrequency: { every: 1, unit: "month" },
      calibrationTolerance: 0.5,
      measurementUnit: "°C",
    });
    const instruments = async (cookie: string) =>
      (await ok(call("GET", "/site/calibration-instruments", undefined, cookie))).instruments.map(
        (row: { id: string }) => row.id,
      );
    expect(await instruments(priya)).toContain(probe.id);
    expect(await instruments(marcus)).not.toContain(probe.id);

    // Maintenance areas endpoint respects facility scope.
    const marcusAreas = await ok(call("GET", "/maintenance/areas", undefined, marcus));
    expect(marcusAreas.areas.map((a: { id: string }) => a.id)).toEqual(
      expect.arrayContaining([areaA, childAreaA]),
    );
    expect(marcusAreas.areas.map((a: { id: string }) => a.id)).not.toContain(areaB);

    // Archived facility refuses new assets and restoring archived assets.
    await fail(
      call("POST", "/assets", { kind: "area", name: "Blocked Area", facilityId: siteArchived }),
      409,
      "facility_archived",
    );
    await ok(call("POST", `/assets/${equipArchived}/archive`));
    await fail(call("POST", `/assets/${equipArchived}/restore`), 409, "facility_archived");

    // Read-only cap refuses writes at Site A.
    await setScope(marcusId, "selected", [{ facilityId: siteA, cap: "read" }]);
    await fail(
      call("PATCH", `/assets/${equipA}`, { notes: "Should fail" }, marcus),
      403,
      "facility_read_only",
    );
    await fail(call("POST", `/assets/${equipA}/archive`, undefined, marcus), 403, "facility_read_only");
    await setScope(marcusId, "selected", [{ facilityId: siteA, cap: "full" }]);
  });

  it("derives maintenance tasks, records, clearances, work orders and calibration links from asset facility", async () => {
    const taskA = await ok(
      call(
        "POST",
        "/maintenance/tasks",
        {
          assetId: equipA,
          title: "Grease Mixer A",
          frequency: { every: 1, unit: "month" },
          clearanceRequired: true,
        },
        marcus,
      ),
      201,
    );
    expect(taskA.facilityId).toBe(siteA);

    const taskB = await ok(
      call(
        "POST",
        "/maintenance/tasks",
        {
          assetId: equipB,
          title: "Grease Mixer B",
          frequency: { every: 1, unit: "month" },
        },
        priya,
      ),
      201,
    );
    const taskGroup = await ok(
      call(
        "POST",
        "/maintenance/tasks",
        {
          assetId: groupVan,
          title: "Check Van Oil",
          frequency: { every: 1, unit: "month" },
        },
        marcus,
      ),
      201,
    );
    expect(taskGroup.facilityId).toBeNull();

    // Marcus sees Site A + group task, never Site B.
    const marcusTasks = await ok(call("GET", "/maintenance/tasks", undefined, marcus));
    expect(marcusTasks.tasks.map((t: { id: string }) => t.id)).toEqual(
      expect.arrayContaining([taskA.id, taskGroup.id]),
    );
    expect(marcusTasks.tasks.map((t: { id: string }) => t.id)).not.toContain(taskB.id);

    // Marcus cannot create task, record or work order against Site B asset (404).
    await fail(
      call(
        "POST",
        "/maintenance/tasks",
        { assetId: equipB, title: "Nope", frequency: { every: 1, unit: "week" } },
        marcus,
      ),
      404,
    );
    await fail(call("POST", "/maintenance/records", { taskId: taskB.id, workDone: "Nope" }, marcus), 404);
    await fail(call("POST", "/maintenance/work-orders", { assetId: equipB, title: "Nope" }, marcus), 404);

    // Record maintenance on Site A and Site B.
    const recA = await ok(
      call("POST", "/maintenance/records", { taskId: taskA.id, workDone: "Greased A" }, marcus),
      201,
    );
    const recB = await ok(
      call("POST", "/maintenance/records", { taskId: taskB.id, workDone: "Greased B" }, priya),
      201,
    );
    expect(recA.facilityId).toBe(siteA);
    await fail(call("GET", `/maintenance/records/${recB.id}`, undefined, marcus), 404);
    await fail(call("POST", `/maintenance/records/${recB.id}/correct`, { reason: "No" }, marcus), 404);
    // Clear Site A record as owner (four-eyes: Marcus recorded it, Ada is an all-facilities manager).
    const cleared = await ok(call("POST", `/maintenance/records/${recA.id}/clearance`, { note: "Safe" }));
    expect(cleared.clearedAt).toBeTruthy();

    // Work orders follow asset facility.
    const woA = await ok(
      call("POST", "/maintenance/work-orders", { assetId: equipA, title: "Belt A" }, marcus),
      201,
    );
    const woB = await ok(
      call("POST", "/maintenance/work-orders", { assetId: equipB, title: "Belt B" }, priya),
      201,
    );
    expect(woA.facilityId).toBe(siteA);
    const marcusWos = await ok(call("GET", "/maintenance/work-orders", undefined, marcus));
    expect(marcusWos.workOrders.map((w: { id: string }) => w.id)).toContain(woA.id);
    expect(marcusWos.workOrders.map((w: { id: string }) => w.id)).not.toContain(woB.id);
    await fail(call("GET", `/maintenance/work-orders/${woB.id}`, undefined, marcus), 404);
    await fail(call("PATCH", `/maintenance/work-orders/${woB.id}`, { priority: "high" }, marcus), 404);

    // Read-only cap at Site A refuses work-order edits and maintenance task updates.
    await setScope(marcusId, "selected", [{ facilityId: siteA, cap: "read" }]);
    await fail(
      call("PATCH", `/maintenance/work-orders/${woA.id}`, { status: "in_progress" }, marcus),
      403,
      "facility_read_only",
    );
    await fail(
      call("PATCH", `/maintenance/tasks/${taskA.id}`, { title: "Blocked" }, marcus),
      403,
      "facility_read_only",
    );
    await setScope(marcusId, "selected", [{ facilityId: siteA, cap: "full" }]);

    // Sync filtering: Marcus sees Site A & groupVan changes, never Site B changes.
    const sync = await ok(call("GET", "/sync?after=0&limit=500", undefined, marcus));
    const entityIds = new Set(sync.changes.map((c: { entityId: string }) => c.entityId));
    expect(entityIds.has(equipA)).toBe(true);
    expect(entityIds.has(taskA.id)).toBe(true);
    expect(entityIds.has(woA.id)).toBe(true);
    expect(entityIds.has(groupVan)).toBe(true);
    expect(entityIds.has(equipB)).toBe(false);
    expect(entityIds.has(taskB.id)).toBe(false);
    expect(entityIds.has(recB.id)).toBe(false);
    expect(entityIds.has(woB.id)).toBe(false);
  });

  it("shows shared instruments without exposing another outlet's calibration or cleaning history", async () => {
    const probe = await addHaccpAsset(call, {
      kind: "equipment",
      name: "Shared probe",
      calibrationFrequency: { every: 1, unit: "month" },
      calibrationTolerance: 0.5,
      measurementUnit: "°C",
      cleaningFrequency: { every: 1, unit: "day" },
    });
    const asset = { assetId: probe.id, facilityId: siteB };
    await ok(call("POST", "/haccp/cleaning", asset), 201);
    const reading = await ok(
      call("POST", "/haccp/calibration", {
        ...asset,
        referenceReading: 100,
        actualReading: 100.2,
        method: "Boiling water",
      }),
      201,
    );
    const calibration = async (cookie: string) =>
      (await ok(call("GET", "/site/calibration-instruments", undefined, cookie))).instruments.find(
        (r: { id: string }) => r.id === probe.id,
      ).lastCalibration;
    expect((await calibration(priya)).id).toBe(reading.id);
    expect(await calibration(marcus)).toBeNull();
    const due = await ok(call("GET", "/haccp/due?include=all", undefined, marcus));
    const checks = due.checks.filter((c: { asset?: { id: string } }) => c.asset?.id === probe.id);
    expect(checks).toHaveLength(2);
    for (const check of checks) expect(check.lastAt).toBeNull();
  });

  it("reserves storage moves for all-facility managers and keeps past readings at the original outlet", async () => {
    const unit = await ok(
      call("POST", "/site/storage/units", {
        name: "Portable chiller",
        kind: "chiller",
        limitMax: 5,
        facilityId: siteA,
      }),
      201,
    );
    const reading = await ok(call("POST", "/site/storage/readings", { unitId: unit.id, value: 3 }), 201);
    const move = (cookie: string) =>
      call("PATCH", "/site/storage/units/" + unit.id, { facilityId: siteB }, cookie);
    await setScope(marcusId, "selected", [
      { facilityId: siteA, cap: "full" },
      { facilityId: siteB, cap: "full" },
    ]);
    try {
      await fail(move(marcus), 403, "facility_scope_required");
      await setScope(marcusId, "all");
      await ok(call("PUT", `/members/${marcusId}/module-access/site`, { level: "write" }));
      await fail(move(marcus), 403, "module_forbidden");
    } finally {
      await ok(call("PUT", `/members/${marcusId}/module-access/site`, { level: "manage" }));
      await setScope(marcusId, "selected", [{ facilityId: siteA, cap: "full" }]);
    }
    const moved = await ok(move(owner));
    expect(moved).toMatchObject({ facilityId: siteB, lastReading: null });
    await fail(call("GET", "/site/storage/readings/" + reading.id, undefined, priya), 404);
    expect(
      (await ok(call("GET", "/site/storage/readings/" + reading.id, undefined, marcus))).facilityId,
    ).toBe(siteA);
  });

  it("moves an area across facilities (manage + all facilities only) and cascades to descendants", async () => {
    const moveArea = (
      await ok(call("POST", "/assets", { kind: "area", name: "Portable Pod", facilityId: siteA }), 201)
    ).id;
    const moveChild = (
      await ok(call("POST", "/assets", { kind: "area", name: "Pod Subroom", parentAreaId: moveArea }), 201)
    ).id;
    const moveEquip = (
      await ok(
        call("POST", "/assets", { kind: "equipment", name: "Pod Chiller", parentAreaId: moveChild }),
        201,
      )
    ).id;

    const device = await ok(
      call("POST", "/site/pest/devices", {
        kind: "rodent_bait_station",
        code: "POD-01",
        location: "Pod door",
        areaId: moveChild,
      }),
      201,
    );
    const deviceIds = async (cookie: string) =>
      (await ok(call("GET", "/site/pest/devices", undefined, cookie))).devices.map(
        (row: { id: string }) => row.id,
      );
    expect(await deviceIds(marcus)).toContain(device.id);
    expect(await deviceIds(priya)).not.toContain(device.id);

    // Restricted user with both sites still cannot move an area (requires all_facilities).
    await setScope(marcusId, "selected", [
      { facilityId: siteA, cap: "full" },
      { facilityId: siteB, cap: "full" },
    ]);
    await fail(
      call("PATCH", `/assets/${moveArea}`, { facilityId: siteB }, marcus),
      403,
      "facility_scope_required",
    );

    // All-facilities non-manager cannot move an area (requires assets:manage).
    await setScope(marcusId, "all");
    await ok(call("PUT", `/members/${marcusId}/module-access/assets`, { level: "write" }));
    await fail(call("PATCH", `/assets/${moveArea}`, { facilityId: siteB }, marcus), 403, "module_forbidden");

    // Restore Marcus's scope & access, then move as owner (all-facilities + manage).
    await ok(call("PUT", `/members/${marcusId}/module-access/assets`, { level: "manage" }));
    await setScope(marcusId, "selected", [{ facilityId: siteA, cap: "full" }]);

    const moved = await ok(call("PATCH", `/assets/${moveArea}`, { facilityId: siteB }));
    expect(moved.facilityId).toBe(siteB);
    expect((await ok(call("GET", `/assets/${moveChild}`))).facilityId).toBe(siteB);
    expect((await ok(call("GET", `/assets/${moveEquip}`))).facilityId).toBe(siteB);

    expect(await deviceIds(marcus)).not.toContain(device.id);
    expect(await deviceIds(priya)).toContain(device.id);

    // Marcus (Site A) no longer sees moved area or its descendants.
    await fail(call("GET", `/assets/${moveArea}`, undefined, marcus), 404);
    await fail(call("GET", `/assets/${moveEquip}`, undefined, marcus), 404);
    // Priya (Site B) now sees them.
    expect((await ok(call("GET", `/assets/${moveEquip}`, undefined, priya))).facilityId).toBe(siteB);
  });

  it("computes maintenance due per facility time zone and filters notification sweep recipients by facility", async () => {
    // 2026-12-12T04:00:00Z is 2026-12-12 in Pacific/Auckland (UTC+13) and 2026-12-11 in Pacific/Honolulu (UTC-10).
    const instant = new Date("2026-12-12T04:00:00Z");
    const aucklandDay = todayInZone("Pacific/Auckland", instant); // 2026-12-12
    const honoluluDay = todayInZone("Pacific/Honolulu", instant); // 2026-12-11
    expect(aucklandDay).not.toBe(honoluluDay);

    const siteNZ = (
      await ok(
        call("POST", "/facilities", { code: "AKL", name: "Auckland", timeZone: "Pacific/Auckland" }),
        201,
      )
    ).id;
    const siteHI = (
      await ok(
        call("POST", "/facilities", { code: "HNL", name: "Honolulu", timeZone: "Pacific/Honolulu" }),
        201,
      )
    ).id;
    const eqNZ = (
      await ok(call("POST", "/assets", { kind: "equipment", name: "NZ Oven", facilityId: siteNZ }), 201)
    ).id;
    const eqHI = (
      await ok(call("POST", "/assets", { kind: "equipment", name: "HI Oven", facilityId: siteHI }), 201)
    ).id;

    // Both tasks have startOn = aucklandDay: due now in Auckland, still in the future in Honolulu!
    const taskNZ = await ok(
      call("POST", "/maintenance/tasks", {
        assetId: eqNZ,
        title: "NZ Check",
        frequency: { every: 1, unit: "month" },
        startOn: aucklandDay,
      }),
      201,
    );
    const taskHI = await ok(
      call("POST", "/maintenance/tasks", {
        assetId: eqHI,
        title: "HI Check",
        frequency: { every: 1, unit: "month" },
        startOn: aucklandDay,
      }),
      201,
    );

    // Marcus manages NZ, Priya manages HI, Ada (owner) manages all.
    await setScope(marcusId, "selected", [{ facilityId: siteNZ, cap: "full" }]);
    await setScope(priyaId, "selected", [{ facilityId: siteHI, cap: "full" }]);

    const { created } = await sweepDueNotifications(ctx.handle.db, {
      activeModules: moduleIds,
      workspaceId,
      now: instant,
    });
    const nzNotifs = created.filter(
      (n) => n.type === "maintenance_due" && (n.data as { subjectId?: string }).subjectId === taskNZ.id,
    );
    const hiNotifs = created.filter(
      (n) => n.type === "maintenance_due" && (n.data as { subjectId?: string }).subjectId === taskHI.id,
    );

    // Honolulu task is NOT due yet in Pacific/Honolulu.
    expect(hiNotifs).toHaveLength(0);
    // Auckland task IS due in Pacific/Auckland, stamped with siteNZ, sent to Ada + Marcus, NOT Priya!
    expect(nzNotifs.map((n) => n.userId).sort()).toEqual([ownerId, marcusId].sort());
    expect(nzNotifs.every((n) => n.facilityId === siteNZ)).toBe(true);

    // Restore Marcus/Priya scopes for cleanliness.
    await setScope(marcusId, "selected", [{ facilityId: siteA, cap: "full" }]);
    await setScope(priyaId, "selected", [{ facilityId: siteB, cap: "full" }]);

    // Verify stored notification visibility: Marcus lost NZ access, so Inbox hides the NZ notification!
    const marcusInbox = await ok(call("GET", "/notifications", undefined, marcus));
    expect(
      marcusInbox.notifications.some(
        (n: { data?: { subjectId?: string } }) => n.data?.subjectId === taskNZ.id,
      ),
    ).toBe(false);
    // Owner (all facilities) still sees it.
    const ownerInbox = await ok(call("GET", "/notifications", undefined, owner));
    expect(
      ownerInbox.notifications.some(
        (n: { data?: { subjectId?: string } }) => n.data?.subjectId === taskNZ.id,
      ),
    ).toBe(true);
  });
});
