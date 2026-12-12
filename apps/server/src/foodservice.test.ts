import { newId } from "@knotworking/core";
import { foodMenus, kitchenDays, workspaces, workspaceMembers } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type Res, type TestCtx } from "./test-utils";

const WS = "/v1/workspaces/acme";
async function body(response: Res, status = 200) {
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(status);
  return result;
}

describe("optional kitchen diary and menus", () => {
  let ctx: TestCtx;
  let owner: string;
  let staff: string;
  let staffId: string;
  const req = (path: string, method = "GET", json?: unknown, cookie = owner) =>
    ctx.req(`${WS}${path}`, { method, cookie, json });
  const other = (path: string, method = "GET", json?: unknown) =>
    ctx.req(`/v1/workspaces/other-kitchen${path}`, { method, cookie: owner, json });
  const grant = async (module: string, level: string) =>
    body(await req(`/members/${staffId}/module-access/${module}`, "PUT", { level }));
  const checklist = async (name: string) => {
    const template = await body(
      await req("/checklists/templates", "POST", {
        name,
        items: [{ prompt: "Check the prep area" }],
      }),
      201,
    );
    const results = [{ itemId: template.items[0].id, result: "pass" }];
    const check = await body(
      await req("/checklists/checks", "POST", { templateId: template.id, results }),
      201,
    );
    return { check, results };
  };

  beforeAll(async () => {
    ctx = await makeApp({
      seed: true,
      activeModules: ["checklists", "items", "food_items", "recipes", "food_diary", "menus"],
    });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    staff = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const ownerId = (await body(await ctx.req("/v1/me", { cookie: owner }))).user.id;
    const [workspace] = await ctx.handle.db
      .insert(workspaces)
      .values({
        slug: "other-kitchen",
        name: "Other kitchen",
      })
      .returning({ id: workspaces.id });
    await ctx.handle.db
      .insert(workspaceMembers)
      .values({ workspaceId: workspace!.id, userId: ownerId, role: "owner" });
    staffId = (await body(await ctx.req("/v1/me", { cookie: staff }))).user.id;
  }, 60_000);
  afterAll(() => ctx?.handle.close());

  it("requires dated checklist evidence, blocks token attestations, and retains review history through corrections", async () => {
    expect((await req("/food-diary", "GET", undefined, staff)).status).toBe(403);
    await grant("food_diary", "write");
    expect((await req("/food-diary", "GET", undefined, staff)).status).toBe(403);
    await grant("checklists", "read");
    const { day, evidence: emptyEvidence } = await body(await req("/food-diary", "GET", undefined, staff));
    const path = `/food-diary/${day}`;
    const open = await checklist("Open kitchen");
    const close = await checklist("Close kitchen");
    const checks = { openingId: open.check.id, closingId: close.check.id, evidence: emptyEvidence };
    await body(
      await req(`${path}/checks`, "PUT", { ...checks, closingId: open.check.id.toUpperCase() }, staff),
      400,
    );
    await body(await req(`${path}/checks`, "PUT", { ...checks, closingId: newId() }, staff), 404);
    await body(await other(`${path}/checks`, "PUT", checks), 404);
    await body(await req(`${path}/checks`, "PUT", checks, staff));
    // A duplicate already stored before validation was tightened must also be ineligible for review.
    await ctx.handle.db
      .update(kitchenDays)
      .set({ closingId: open.check.id })
      .where(eq(kitchenDays.openingId, open.check.id));
    const duplicated = await body(await req("/food-diary"));
    expect(duplicated).toMatchObject({ ready: false, reviewed: false });
    await body(
      await req(`${path}/reviews`, "POST", { evidence: duplicated.evidence, note: "Duplicate evidence" }),
      409,
    );
    await body(await req(`${path}/checks`, "PUT", { ...checks, evidence: duplicated.evidence }, staff));

    const probe = { subject: "Lunch service", celsius: 72.36 };
    await body(
      await req(`${path}/probes`, "POST", { ...probe, measuredAt: "2000-01-01T12:00:00Z" }, staff),
      400,
    );
    const { token } = await body(
      await ctx.req("/v1/me/api-tokens", {
        method: "POST",
        cookie: owner,
        json: { name: "agent", scope: "write" },
      }),
      201,
    );
    const tokenResponse = await body(
      await ctx.req(`${WS}${path}/probes`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, origin: "" },
        json: probe,
      }),
      403,
    );
    expect(tokenResponse.error.code).toBe("token_not_allowed");
    await body(await req(`${path}/probes`, "POST", probe, staff), 201);

    const before = await body(await req("/food-diary"));
    expect(before.snapshot.probes[0]).toMatchObject({ celsius: 72.36, recordedByName: expect.any(String) });
    const review = { evidence: before.evidence, note: "Reviewed opening, closing and reading." };
    await body(await req(`${path}/reviews`, "POST", review, staff), 403);
    const signed = await body(await req(`${path}/reviews`, "POST", review), 201);
    expect((await body(await req("/food-diary"))).reviewed).toBe(true);
    await body(await req(`${path}/reviews`, "POST", review), 409);

    const replacement = await body(
      await req(`/checklists/checks/${close.check.id}/correct`, "POST", {
        reason: "Corrected completion",
        results: close.results,
      }),
      201,
    );
    const changed = await body(await req("/food-diary"));
    expect(changed).toMatchObject({ reviewed: false, ready: false });
    expect(changed.snapshot.closing.correctedByCheckId).toBe(replacement.id);
    await body(await req(`${path}/reviews`, "POST", review), 409);
    await body(await other(`${path}/reviews/${signed.id}`), 404);
    const historical = await body(await req(`${path}/reviews/${signed.id}`));
    expect(historical.snapshot.closing).toMatchObject({ id: close.check.id, correctedByCheckId: null });
    await body(await req(`${path}/checks`, "PUT", { ...checks, evidence: before.evidence }, staff), 409);
    await body(
      await req(
        `${path}/checks`,
        "PUT",
        { ...checks, closingId: replacement.id, evidence: changed.evidence },
        staff,
      ),
    );
    const refreshed = await body(await req("/food-diary"));
    await body(await req(`${path}/reviews`, "POST", { ...review, evidence: refreshed.evidence }), 201);
    expect((await body(await req("/food-diary"))).reviews).toHaveLength(2);
  });

  it("pins approved recipes and reports drift, missing data and original declarations", async () => {
    await grant("items", "read");
    await grant("recipes", "read");
    await grant("menus", "read");
    await body(await req("/menus", "GET", undefined, staff), 403);
    await grant("food_items", "read");
    await body(await req("/menus", "GET", undefined, staff));
    await body(await req("/menus", "POST", {}, staff), 403);
    const ingredient = await body(
      await req("/items", "POST", {
        name: "Dairy",
        code: "MEN-DAIRY",
        type: "ingredient",
        unit: "kg",
        allergens: ["milk"],
      }),
      201,
    );
    const missing = await body(
      await req("/items", "POST", {
        name: "Unspecified",
        code: "MEN-UNKNOWN",
        type: "ingredient",
        unit: "kg",
      }),
      201,
    );
    const output = await body(
      await req("/items", "POST", {
        name: "Menu dish",
        code: "MEN-DISH",
        type: "finished",
        unit: "kg",
        mayContain: ["nuts"],
      }),
      201,
    );
    const recipe = await body(
      await req("/recipes", "POST", {
        name: "Recipe for menus",
        code: "MEN-R",
        outputItemId: output.id,
      }),
      201,
    );
    const draft = {
      yieldQuantity: 1,
      yieldUnit: "kg",
      lines: [
        { itemId: ingredient.id, quantity: 1, unit: "kg" },
        { itemId: missing.id, quantity: 1, unit: "kg" },
      ],
    };
    const version = await body(await req(`/recipes/${recipe.id}/draft`, "PUT", draft));
    const menuInput = {
      name: "Lunch",
      dishes: [
        { name: "Main", sources: [{ kind: "recipe", id: version.id }] },
        { name: "Extras", sources: [{ kind: "item", id: ingredient.id }] },
        { name: "Special", sources: [] },
      ],
    };
    await body(await req("/menus", "POST", menuInput), 400);
    await body(await req(`/recipes/${recipe.id}/draft/approve`, "POST"));
    const available = await body(await req("/menus/sources?q=Recipe%20for%20menus"));
    expect(available.options).toEqual([expect.objectContaining({ id: version.id })]);
    const { id } = await body(await req("/menus", "POST", menuInput), 201);
    const legacyDishes = [
      { name: "Special", sources: [] },
      { name: "Special", sources: [{ kind: "recipe" as const, id: version.id as string }] },
    ];
    const legacy = await body(await req("/menus", "POST", { name: "Legacy", dishes: legacyDishes }), 201);
    await ctx.handle.db.update(foodMenus).set({ dishes: legacyDishes }).where(eq(foodMenus.id, legacy.id));
    await body(await other(`/menus/${id}`), 404);
    await body(await other("/menus", "POST", menuInput), 400);
    const read = () => req(`/menus/${id}`, "GET", undefined, staff).then((res) => body(res));
    const initial = await read();
    const statuses = (dish: { columns: { code: string; status: string }[] }) =>
      Object.fromEntries(dish.columns.map(({ code, status }) => [code, status]));
    expect(statuses(initial.matrix[0])).toMatchObject({
      milk: "Contains",
      nuts: "May contain",
      eggs: "Unknown",
    });
    expect(statuses(initial.matrix[1])).toMatchObject({ milk: "Contains", nuts: "Not declared" });
    expect(statuses(initial.matrix[2])).toMatchObject({ milk: "Unknown" });
    expect(initial.matrix[0].provenance[0]).toMatchObject({
      approved: { contains: ["milk"] },
      ingredients: expect.arrayContaining([expect.objectContaining({ id: missing.id, declaration: null })]),
    });

    await body(await req(`/items/${ingredient.id}`, "PATCH", { allergens: ["eggs"] }));
    await body(await req(`/recipes/${recipe.id}/draft`, "PUT", draft));
    const newer = await body(await req(`/recipes/${recipe.id}/draft/approve`, "POST"));
    expect(newer.id).not.toBe(version.id);
    const changed = await read();
    expect(changed.menu.dishes[0].sources[0].id).toBe(version.id);
    expect(statuses(changed.matrix[0])).toMatchObject({
      milk: "Contains",
      eggs: "Contains",
      nuts: "May contain",
    });
    expect(changed.matrix[0].provenance[0].issues).toEqual(
      expect.arrayContaining(["Recipe version superseded", "Declarations differ from approval"]),
    );
    await body(
      await req(`/menus/${legacy.id}`, "PUT", {
        name: "Legacy",
        revision: 1,
        dishes: [{ ...legacyDishes[1], id: null }],
      }),
      400,
    );
    const withGarnish = {
      ...legacyDishes[1]!,
      sources: [...legacyDishes[1]!.sources, { kind: "item", id: ingredient.id }],
    };
    await body(
      await req(`/menus/${legacy.id}`, "PUT", {
        name: "Legacy",
        revision: 1,
        dishes: [withGarnish],
      }),
    );
    expect((await body(await req(`/menus/${legacy.id}`))).menu.dishes).toMatchObject([withGarnish]);
    await body(
      await req(`/menus/${id}`, "PUT", {
        ...menuInput,
        revision: 1,
        dishes: [...changed.menu.dishes, menuInput.dishes[0]],
      }),
      400,
    );
    await body(
      await req(`/menus/${id}`, "PUT", {
        ...menuInput,
        revision: 1,
        dishes: [...menuInput.dishes, menuInput.dishes[0]],
      }),
      400,
    );
    const [main, ...others] = changed.menu.dishes;
    await body(
      await req(`/menus/${id}`, "PUT", {
        ...menuInput,
        archived: true,
        revision: 1,
        dishes: [...others, { ...main, name: "Main course" }],
      }),
    );
    await body(await req(`/menus/${id}`, "PUT", { ...menuInput, revision: 1 }), 409);
    expect((await read()).menu).toMatchObject({
      archived: true,
      revision: 2,
      dishes: [...others, { ...main, name: "Main course" }],
    });
  });

  it("shares one matrix while preserving outlet labels outside an editor's scope", async () => {
    for (const module of ["items", "food_items", "recipes", "menus"]) await grant(module, "write");
    const outlet = async (code: string) =>
      (await body(await req("/facilities", "POST", { code, name: code }), 201)).id;
    const a = await outlet("CAFE"),
      b = await outlet("KIOSK");
    await body(
      await req(`/members/${staffId}/facility-access`, "PUT", {
        scope: "selected",
        facilities: [{ facilityId: a }],
      }),
    );
    const draft = { name: "Breakfast", dishes: [{ name: "Special", sources: [] }] };
    const { id } = await body(await req("/menus", "POST", { ...draft, facilityIds: [a, b] }), 201);
    const path = "/menus/" + id;
    const visible = await body(await req(path, "GET", undefined, staff));
    expect(visible.menu.outlets).toEqual([{ id: a, name: "CAFE" }]);
    expect(JSON.stringify(await body(await req("/menus", "GET", undefined, staff)))).not.toContain(b);
    await body(await req(path, "PUT", { ...draft, revision: 1, facilityIds: [b] }, staff), 404);
    await body(await req(path, "PUT", { ...draft, revision: 1, facilityIds: [] }, staff));
    expect((await body(await req(path))).menu.outlets).toEqual([{ id: b, name: "KIOSK" }]);
    expect((await body(await req(path, "GET", undefined, staff))).matrix).toEqual(visible.matrix);
  });
});
