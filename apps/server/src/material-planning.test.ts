import { addWeeks, DEFAULT_TIME_ZONE, newId, todayInZone, weekStart } from "@knotworking/core";
import { expect, it } from "vitest";
import { prepareDespatch } from "./despatch-test-helpers";
import { makeApp, signIn } from "./test-utils";

it("projects outstanding sales, forecast consumption and time-phased net materials without writing orders or batches", async () => {
  const ctx = await makeApp({ seed: true });
  try {
    const ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    const marcus = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const today = todayInZone(DEFAULT_TIME_ZONE);
    const due = addWeeks(weekStart(today), 1);
    const call = async (method: string, path: string, json?: unknown, status = 200, cookie = ada) => {
      const res = await ctx.req(`/v1/workspaces/acme${path}`, { method, json, cookie });
      const body = await res.json();
      expect(res.status, `${method} ${path}: ${JSON.stringify(body)}`).toBe(status);
      return body;
    };
    const item = async (code: string, type: string, unit: string) =>
      (await call("POST", "/items", { code, name: code, type, unit }, 201)).id as string;
    const cake = await item("MRP-CAKE", "finished", "each");
    const flour = await item("MRP-FLR", "ingredient", "kg");
    const customer = await call(
      "POST",
      "/customers",
      { code: "MRP-SHOP", name: "Market", address: "1 High Street" },
      201,
    );
    const order = async (quantity: number) =>
      call(
        "POST",
        "/sales/orders",
        {
          commandId: newId(),
          kind: "order",
          document: {
            customerId: customer.id,
            currency: "GBP",
            lines: [{ itemId: cake, quantity, unit: "each", dueOn: due, unitPrice: 2 }],
          },
        },
        201,
      );
    const sale = await order(15);
    let confirmed = await call("POST", `/sales/orders/${sale.id}/confirm`, {
      commandId: newId(),
      expectedRevision: sale.revision,
      reason: "Confirmed by sales",
    });
    await order(1000); // Drafts contribute nothing.
    await call("PUT", "/demand/lines", {
      lines: [
        {
          itemId: cake,
          period: due,
          quantity: 18,
          customer: "Market",
          externalRef: `sales-customer:${customer.id}`,
        },
        { itemId: cake, period: due, quantity: 2, customer: "Market outlet" },
      ],
    });
    const recipe = await call(
      "POST",
      "/recipes",
      {
        code: "MRP-R",
        name: "Cake",
        outputItemId: cake,
        draft: { yieldQuantity: 12, yieldUnit: "each", lines: [{ itemId: flour, quantity: 1, unit: "kg" }] },
      },
      201,
    );
    await call("POST", `/recipes/${recipe.id}/draft/approve`);
    const batch = await call(
      "POST",
      "/production/batches",
      { recipeId: recipe.id, plannedOn: due, batches: 1 },
      201,
    );
    const supplier = await call("POST", "/suppliers", { name: "MRP Mill" }, 201);
    await call("POST", `/suppliers/${supplier.id}/approval`, { status: "approved" });
    const location = await call("POST", "/stock/locations", { code: "MRP-STORE", name: "MRP Store" }, 201);
    const po = await call(
      "POST",
      "/purchasing/orders",
      {
        supplierId: supplier.id,
        expectedOn: due,
        lines: [{ itemId: flour, quantity: 1.5, unit: "kg", unitPrice: 1 }],
      },
      201,
    );
    await call("POST", `/purchasing/orders/${po.id}/send`, {});
    const delivery = await call(
      "POST",
      `/purchasing/orders/${po.id}/receipts`,
      {
        receivedOn: today,
        lines: [
          {
            lineId: po.lines[0].id,
            outcome: "accepted",
            quantity: 0.5,
            unit: "kg",
            locationId: location.id,
            supplierLotCode: "MRP-LOT",
          },
        ],
      },
      201,
    );
    await call(
      "POST",
      `/production/batches/${batch.id}/reservations`,
      {
        lines: [{ lotId: delivery.receipts[0].lotId, quantity: 0.25, unit: "kg" }],
      },
      201,
    );

    const path = `/demand/material-plan?to=${due}&makeDays=0&buyDays=1`;
    const batchesBefore = await call("GET", "/production/batches");
    const ordersBefore = await call("GET", "/purchasing/orders");
    const plan = await call("GET", path);
    expect(plan.available).toBe(true);
    expect(plan.forecasts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ consumed: 15, remaining: 3, reason: "matched" }),
        expect.objectContaining({ consumed: 0, remaining: 2, reason: "no_stable_customer_reference" }),
      ]),
    );
    const row = (itemId: string) => plan.rows.find((entry: { itemId: string }) => entry.itemId === itemId);
    expect(row(cake).periods[0]).toMatchObject({
      date: due,
      fromSupply: 12,
      shortage: 8,
      proposal: { action: "make", quantity: 12, releaseOn: due },
    });
    expect(row(flour)).toMatchObject({
      onHand: 500,
      held: 250,
      free: 250,
      periods: [
        {
          fromStock: 250,
          fromSupply: 1000,
          proposal: { action: "buy", quantity: 500 },
          sources: expect.arrayContaining([
            expect.objectContaining({ source: "batch", quantity: 750, reserved: 250 }),
          ]),
        },
      ],
    });
    expect(await call("GET", path)).toEqual(plan);
    expect(await call("GET", "/production/batches")).toEqual(batchesBefore);
    expect(await call("GET", "/purchasing/orders")).toEqual(ordersBefore);

    const shippedLot = await call(
      "POST",
      "/stock/receipts",
      {
        itemId: cake,
        locationId: location.id,
        lotCode: "MRP-CAKE-LOT",
        quantity: 17,
        unit: "each",
        receivedOn: today,
        expiresOn: today,
        expiryType: "best_before",
        reason: "Forecast regression fixture",
      },
      201,
    );
    const cakeFrom = (snapshot: typeof plan) =>
      snapshot.rows.find((entry: { itemId: string }) => entry.itemId === cake);
    expect(cakeFrom(await call("GET", path)).periods[0]).toMatchObject({ fromStock: 0, shortage: 8 });
    const ship = async (salesOrder: typeof sale, quantity: number) => {
      const despatch = await call(
        "POST",
        "/despatch",
        {
          customerId: customer.id,
          despatchedOn: today,
          lines: [{ lotId: shippedLot.id, locationId: location.id, quantity, unit: "each" }],
        },
        201,
      );
      const ready = await prepareDespatch(
        (method, path, json) => ctx.req(`/v1/workspaces/acme${path}`, { method, json, cookie: ada }),
        despatch.id,
      );
      expect(ready.error).toBeUndefined();
      await call("POST", `/despatch/${despatch.id}/confirm`, {
        commandId: newId(),
        expectedUpdatedAt: ready.stamp,
      });
      return call("POST", `/sales/orders/${salesOrder.id}/fulfilments`, {
        commandId: newId(),
        expectedRevision: salesOrder.revision,
        orderLineId: salesOrder.lines[0].id,
        despatchLineId: despatch.lines[0].id,
        reason: "Matched against the forecast order",
      });
    };
    confirmed = await ship({ ...sale, revision: confirmed.revision }, 4);
    const partial = await call("GET", path);
    expect(partial.forecasts).toEqual(expect.arrayContaining([expect.objectContaining({ consumed: 15 })]));
    expect(cakeFrom(partial).periods[0]).toMatchObject({
      shortage: 4,
      sources: expect.arrayContaining([expect.objectContaining({ source: "sales", quantity: 11 })]),
    });
    await ship({ ...sale, revision: confirmed.revision }, 11);
    const full = await call("GET", path);
    expect(full.forecasts).toEqual(expect.arrayContaining([expect.objectContaining({ consumed: 15 })]));
    expect(cakeFrom(full).periods[0].sources.map((source: { source: string }) => source.source)).toEqual([
      "forecast",
      "forecast",
    ]);

    const cancelled = await order(6);
    const beforeCancellation = await call("POST", `/sales/orders/${cancelled.id}/confirm`, {
      commandId: newId(),
      expectedRevision: cancelled.revision,
      reason: "Confirmed by sales",
    });
    const shippedBeforeCancel = await ship({ ...cancelled, revision: beforeCancellation.revision }, 2);
    await call("POST", `/sales/orders/${cancelled.id}/cancel`, {
      commandId: newId(),
      expectedRevision: shippedBeforeCancel.revision,
      reason: "Cancel unshipped balance",
    });
    const afterCancellation = await call("GET", path);
    expect(afterCancellation.forecasts).toEqual(
      expect.arrayContaining([expect.objectContaining({ consumed: 17, remaining: 1 })]),
    );
    expect(
      cakeFrom(afterCancellation).periods[0].sources.map((source: { source: string }) => source.source),
    ).toEqual(["forecast", "forecast"]);

    const { members } = await call("GET", "/members");
    const member = members.find((entry: { email: string }) => entry.email === "marcus@knotworking.dev");
    await call("PUT", `/members/${member.userId}/module-access/items`, { level: "read" });
    await call("PUT", `/members/${member.userId}/module-access/demand`, { level: "read" });
    const unavailable = await call("GET", path, undefined, 200, marcus);
    expect(unavailable).toEqual({
      available: false,
      missing: expect.arrayContaining(["sales", "purchasing"]),
    });
    await call("GET", "/demand/material-plan?buyDays=-1", undefined, 400);
  } finally {
    await ctx.handle.close();
  }
}, 60_000);
