import { addDays, DEFAULT_TIME_ZONE, newId, todayInZone } from "@knotworking/core";
import { jobCards, syncChanges } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const day = todayInZone(DEFAULT_TIME_ZONE);
const end = addDays(day, 4);
const scope = "/v1/workspaces/acme";
const cardPath = (id: string) => `/routings/job-cards/${id}`;
const batchPath = (id: string) => `/routings/batches/${id}/job-cards`;
const centrePath = (id: string) => `/routings/work-centres/${id}`;

describe("Routings facilities", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let memberId: string;
  let north: string;
  let south: string;
  let northCentre: string;
  let southCentre: string;
  let northStore: string;
  let southStore: string;
  let recipeId: string;
  let ingredient: string;
  let routingId: string;
  let operationId: string;
  let northBatch: string;
  let southBatch: string;
  let northCard: string;
  let southCard: string;

  const request = (method: string, path: string, json?: unknown, cookie = owner) =>
    ctx.req(scope + path, { method, json, cookie });
  const read = async (result: ReturnType<typeof request>, status = 200) => {
    const response = await result;
    const body = response.status === 204 ? null : await response.json();
    expect(response.status, JSON.stringify(body)).toBe(status);
    return body;
  };
  const setAccess = (facilities: { facilityId: string; cap?: "read" | "full" }[]) =>
    read(request("PUT", `/members/${memberId}/facility-access`, { scope: "selected", facilities }));
  const centre = (code: string, facilityId: string, costPerHour: number) =>
    read(request("POST", "/routings/work-centres", { code, name: code, facilityId, costPerHour }), 201);
  const batch = (facilityId: string, outputLocationId: string, lineId?: string) =>
    read(
      request("POST", "/production/batches", {
        recipeId,
        batches: 2,
        plannedOn: day,
        facilityId,
        outputLocationId,
        lineId,
      }),
      201,
    );
  const overrides = (workCentreId: string) => ({ workCentres: { [operationId]: workCentreId } });

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    member = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const { members } = await read(request("GET", "/members"));
    memberId = members.find((m: { email: string }) => m.email === "marcus@knotworking.dev").userId;
    for (const module of ["items", "recipes", "stock", "production", "routings", "purchasing", "costing"]) {
      await read(request("PUT", `/members/${memberId}/module-access/${module}`, { level: "manage" }));
    }
    north = (await read(request("POST", "/facilities", { code: "NR", name: "North" }), 201)).id;
    south = (await read(request("POST", "/facilities", { code: "SR", name: "South" }), 201)).id;
    northCentre = (await centre("NORTH-CELL", north, 30)).id;
    southCentre = (await centre("SOUTH-SECRET-CELL", south, 60)).id;
    const store = async (facilityId: string) =>
      (await read(request("POST", "/stock/locations", { name: "Routings stock", facilityId }), 201)).id;
    northStore = await store(north);
    southStore = await store(south);
    const item = async (code: string, type: string) =>
      (await read(request("POST", "/items", { code, name: code, type, unit: "each" }), 201)).id;
    ingredient = await item("ROUT-COMP", "ingredient");
    const outputItemId = await item("ROUT-PRODUCT", "finished");
    recipeId = (
      await read(
        request("POST", "/recipes", {
          code: "ROUT-RECIPE",
          name: "Assembly bill",
          outputItemId,
          draft: {
            yieldQuantity: 1,
            yieldUnit: "each",
            lines: [{ itemId: ingredient, quantity: 1, unit: "each" }],
          },
        }),
        201,
      )
    ).id;
    await read(request("POST", `/recipes/${recipeId}/draft/approve`));
    routingId = (
      await read(
        request("POST", "/routings", {
          code: "ROUT-ASSEMBLY",
          name: "Assembly",
          recipeId,
          draft: { operations: [{ name: "Assemble", workCentreId: southCentre, runMinutes: 15 }] },
        }),
        201,
      )
    ).id;
    const approved = await read(request("POST", `/routings/${routingId}/draft/approve`));
    operationId = approved.versions[0].operations[0].id;
    northBatch = (await batch(north, northStore)).id;
    southBatch = (await batch(south, southStore)).id;
    northCard = (await read(request("POST", batchPath(northBatch), overrides(northCentre)), 201)).jobCards[0]
      .id;
    southCard = (await read(request("POST", batchPath(southBatch)), 201)).jobCards[0].id;
  }, 60_000);
  afterAll(() => ctx?.handle.close());

  it("filters centre, card and schedule reads and redacts shared work centre references", async () => {
    await setAccess([{ facilityId: north, cap: "read" }]);
    for (const [path, visible, hidden] of [
      ["/routings/work-centres", northCentre, southCentre],
      ["/routings/job-cards", northCard, southCard],
      [`/routings/schedule?day=${day}`, northCentre, southCentre],
      [`/routings/schedule/plan?from=${day}&to=${end}`, northCard, southCard],
    ] as const) {
      const data = JSON.stringify(await read(request("GET", path, undefined, member)));
      expect(data).toContain(visible);
      expect(data).not.toContain(hidden);
    }
    expect(
      (await read(request("GET", `/routings/job-cards?facilityIds=${south}`, undefined, member))).total,
    ).toBe(0);
    for (const path of [
      centrePath(southCentre),
      cardPath(southCard),
      batchPath(southBatch),
      `/costing/batches/${southBatch}`,
    ]) {
      await read(request("GET", path, undefined, member), 404);
    }
    expect(await read(request("GET", cardPath(northCard), undefined, member))).toMatchObject({
      facilityId: north,
    });
    const routing = await read(request("GET", `/routings/${routingId}`, undefined, member));
    expect(routing.versions[0].operations[0]).toMatchObject({
      id: operationId,
      workCentreId: null,
      workCentre: null,
      expectedCost: null,
    });
    expect(routing.versions[0].totals.expectedCost).toBeNull();
    expect(JSON.stringify(routing)).not.toContain("SOUTH-SECRET-CELL");
    const sync = JSON.stringify(await read(request("GET", "/sync?after=0&limit=1000", undefined, member)));
    expect(sync).toContain(northCard);
    expect(sync).toContain(operationId);
    expect(sync).not.toContain(southCard);
    expect(sync).not.toContain(southCentre);
    await read(request("PATCH", `/routings/${routingId}`, { name: "Changed" }, member), 403);
  });

  it("checks read-only and invisible facilities before reporting card or centre state", async () => {
    await setAccess([{ facilityId: north, cap: "read" }]);
    const writes = (id: string) =>
      [
        ["PUT", `${cardPath(id)}/schedule`, { scheduledOn: day }],
        ["POST", `${cardPath(id)}/timer/start`, {}],
        ["POST", `${cardPath(id)}/timer/stop`, undefined],
        ["POST", `${cardPath(id)}/time`, { minutes: 10 }],
        ["POST", `${cardPath(id)}/time/${newId()}/void`, { reason: "Correction" }],
        ["POST", `${cardPath(id)}/quantities`, { good: 1, unit: "each" }],
        ["POST", `${cardPath(id)}/quantities/${newId()}/void`, { reason: "Correction" }],
        ["POST", `${cardPath(id)}/exceptions`, { kind: "machine", description: "Offline" }],
        ["POST", `${cardPath(id)}/exceptions/${newId()}/resolve`, { resolution: "Fixed" }],
        ["POST", `${cardPath(id)}/complete`, {}],
        ["POST", `${cardPath(id)}/output`, { quantity: 1, unit: "each" }],
        [
          "POST",
          `${cardPath(id)}/consumption`,
          { lines: [{ lotId: newId(), locationId: northStore, quantity: 1, unit: "each" }] },
        ],
      ] as const;
    for (const [id, status] of [
      [northCard, 403],
      [southCard, 404],
    ] as const) {
      for (const [method, path, json] of writes(id)) {
        await read(request(method, path, json, member), status);
      }
    }
    for (const [facilityId, centreId, batchId, status] of [
      [north, northCentre, northBatch, 403],
      [south, southCentre, southBatch, 404],
    ] as const) {
      await read(
        request("POST", "/routings/work-centres", { code: "DENIED", name: "Denied", facilityId }, member),
        status,
      );
      await read(request("PATCH", centrePath(centreId), { status: "archived" }, member), status);
      await read(request("POST", batchPath(batchId), undefined, member), status);
      await read(request("DELETE", batchPath(batchId), undefined, member), status);
    }
    const plan = await read(
      request("GET", `/routings/schedule/plan?from=${day}&to=${end}&facilityIds=${north}`, undefined, member),
    );
    expect(plan.proposals).toHaveLength(1);
    await read(
      request(
        "POST",
        "/routings/schedule/plan",
        {
          from: day,
          to: end,
          facilityIds: north,
          revision: plan.revision,
        },
        member,
      ),
      403,
    );
  });

  it("requires write access at both sites for a move and invalidates both views", async () => {
    await setAccess([{ facilityId: north }, { facilityId: south, cap: "read" }]);
    const movable = await read(
      request("POST", "/routings/work-centres", { code: "MOVABLE", name: "Movable" }, member),
      201,
    );
    expect(movable).toMatchObject({ facilityId: north, facilityDefaulted: false });
    await read(request("PATCH", centrePath(movable.id), { facilityId: south }, member), 403);
    expect(
      (await read(request("PATCH", centrePath(northCentre), { facilityId: south }), 409)).error.code,
    ).toBe("work_centre_in_use");
    const before = (
      await ctx.handle.db.select({ id: syncChanges.id }).from(syncChanges).orderBy(syncChanges.id)
    ).at(-1)?.id;
    const moved = await read(request("PATCH", centrePath(movable.id), { facilityId: south }));
    expect(moved.facilityId).toBe(south);
    const changes = (await read(request("GET", `/sync?after=${before}&limit=100`))).changes;
    expect(changes.filter((change: { entity: string }) => change.entity === "facility_scope")).toEqual(
      expect.arrayContaining([north, south].map((id) => expect.objectContaining({ entityId: id }))),
    );
    await setAccess([{ facilityId: north }]);
    await read(request("GET", centrePath(movable.id), undefined, member), 404);
    const archived = (await read(request("POST", "/facilities", { code: "OLD", name: "Old" }), 201)).id;
    await read(request("PATCH", `/facilities/${archived}`, { status: "archived" }));
    expect(
      (await read(request("PATCH", centrePath(movable.id), { facilityId: archived }), 409)).error.code,
    ).toBe("facility_archived");
  });

  it("makes a shared method usable with local work centres and keeps open cards local", async () => {
    await setAccess([{ facilityId: north }]);
    const line = await read(
      request("POST", "/production/lines", { name: "Routing line", facilityId: north }),
      201,
    );
    const next = await batch(north, northStore, line.id);
    const noDefault = await read(request("POST", batchPath(next.id), undefined, member), 409);
    expect(noDefault.error.code).toBe("work_centre_required");
    expect(JSON.stringify(noDefault)).not.toContain("SOUTH-SECRET-CELL");
    await read(request("POST", batchPath(next.id), overrides(southCentre), member), 404);
    expect((await read(request("POST", batchPath(next.id), overrides(southCentre)), 409)).error.code).toBe(
      "work_centre_facility_mismatch",
    );
    const made = await read(request("POST", batchPath(next.id), overrides(northCentre), member), 201);
    const cardId = made.jobCards[0].id;
    expect(made.jobCards[0]).toMatchObject({
      facilityId: north,
      workCentre: { id: northCentre },
      costPerHour: 30,
    });
    expect(
      (
        await read(
          request("PUT", `/facilities/assignments/production/${line.id}`, { facilityId: south }),
          409,
        )
      ).error.code,
    ).toBe("line_has_open_job_cards");
    await read(
      request("PATCH", `/production/batches/${next.id}`, { lineId: null, outputLocationId: southStore }),
      409,
    );
    await read(
      request("PUT", `${cardPath(cardId)}/schedule`, { workCentreId: southCentre, scheduledOn: day }, member),
      404,
    );
    const alternate = await centre("NORTH-ALT", north, 42);
    await read(
      request(
        "PUT",
        `${cardPath(cardId)}/schedule`,
        { workCentreId: alternate.id, scheduledOn: day },
        member,
      ),
    );
    expect(await read(request("GET", cardPath(cardId), undefined, member))).toMatchObject({
      facilityId: north,
      scheduledOn: day,
      costPerHour: 42,
      workCentre: { id: alternate.id },
    });
  });

  it("rechecks quantity, consumption and output receipts and costs visible work by batch", async () => {
    await setAccess([{ facilityId: north }, { facilityId: south }]);
    await read(request("POST", `/production/batches/${northBatch}/start`, {}));
    const lot = await read(
      request("POST", "/stock/receipts", {
        locationId: southStore,
        itemId: ingredient,
        quantity: 2,
        unit: "each",
        receivedOn: day,
      }),
      201,
    );
    const commands = [
      ["quantities", { good: 1, unit: "each", commandId: newId() }],
      [
        "consumption",
        {
          lines: [{ lotId: lot.id, locationId: southStore, quantity: 1, unit: "each" }],
          commandId: newId(),
        },
      ],
      ["output", { quantity: 1, unit: "each", commandId: newId() }],
    ] as const;
    const send = ([action, json]: (typeof commands)[number]) =>
      request("POST", `${cardPath(northCard)}/${action}`, json, member);
    for (const command of commands) {
      await read(send(command), 201);
      await read(send(command), 201);
    }
    await read(request("POST", `${cardPath(northCard)}/time`, { minutes: 30 }, member), 201);
    await setAccess([{ facilityId: north }]);
    await read(send(commands[1]), 404);
    const detail = await read(request("GET", cardPath(northCard), undefined, member));
    expect(detail.quantities).toHaveLength(1);
    expect(detail.records).toEqual([expect.objectContaining({ kind: "output", locationId: northStore })]);
    expect(
      (await read(request("GET", `/costing/batches/${northBatch}`, undefined, member))).operations,
    ).toMatchObject({ actualCost: 15, actualMinutes: 30, operations: [{ jobCardId: northCard }] });

    // A migrated card may retain an out-of-site work centre. The centre disappears from
    // restricted reads, while the work and frozen cost remain attributable to the visible batch.
    await ctx.handle.db.update(jobCards).set({ workCentreId: southCentre }).where(eq(jobCards.id, northCard));
    const legacy = await read(request("GET", `/costing/batches/${northBatch}`, undefined, member));
    expect(legacy.operations).toMatchObject({
      actualCost: 15,
      operations: [{ jobCardId: northCard, workCentre: null, costPerHour: null }],
    });
    expect(
      (await read(request("GET", `/routings/job-cards?workCentreId=${southCentre}`, undefined, member)))
        .total,
    ).toBe(0);
    await setAccess([{ facilityId: north, cap: "read" }, { facilityId: south }]);
    for (const command of commands) await read(send(command), 403);
    await setAccess([{ facilityId: south }]);
    for (const command of commands) await read(send(command), 404);
  });

  it("allows archiving a work centre at an archived facility, while refusing reactivation there", async () => {
    const temp = (
      await read(request("POST", "/facilities", { code: "ARCH-WC", name: "Archived WC Site" }), 201)
    ).id;
    const wc = (await centre("ARCH-CELL", temp, 20)).id;
    await read(request("PATCH", `/facilities/${temp}`, { status: "archived" }));
    const archived = await read(request("PATCH", centrePath(wc), { status: "archived" }));
    expect(archived.status).toBe("archived");
    const restored = await request("PATCH", centrePath(wc), { status: "active" });
    expect(restored.status).toBe(409);
  });
});
