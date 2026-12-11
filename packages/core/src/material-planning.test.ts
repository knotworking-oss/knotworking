import { describe, expect, it } from "vitest";
import {
  buildMaterialPlan,
  consumeMaterialForecasts,
  groupMaterialPurchases,
  type MaterialNeed,
  type PlanningRecipe,
} from "./material-planning";

describe("sales-driven material planning", () => {
  const today = "2026-11-30";
  const item = (id: string, stock = 0, useBy: string | null = null) => ({
    id,
    active: true,
    conventionallyMade: false,
    onHand: stock,
    freeLots: [{ quantity: stock, lastUsableOn: useBy }],
  });
  const need = (itemId: string, date: string, quantity: number): MaterialNeed => ({
    itemId,
    date,
    quantity,
    source: "sales",
    reference: "SO-1",
  });
  const recipe = (
    itemId: string,
    yieldQuantity: number,
    component: string,
    quantity: number,
  ): PlanningRecipe => ({
    id: itemId,
    versionId: itemId + "-1",
    code: itemId,
    itemId,
    yield: yieldQuantity,
    lines: [{ itemId: component, quantity }],
  });

  it("consumes committed sales once by linked customer, item and ISO week", () => {
    const customerId = "01234567-89ab-cdef-0123-456789abcdef";
    const link = `sales-customer:${customerId}`;
    const forecast = (id: string, externalRef: string, itemId = "cake", periodStart = today) => ({
      id,
      externalRef,
      itemId,
      periodStart,
      quantity: 8,
    });
    const result = consumeMaterialForecasts(
      [
        { ...need("cake", "2026-12-02", 0), forecastQuantity: 10, customerId },
        { ...need("cake", "2026-12-09", 4), forecastQuantity: 4, customerId: "other" },
      ],
      [
        forecast("a", link),
        forecast("b", link),
        forecast("c", "Same Customer Name"),
        forecast("d", link, "cake", "2026-12-07"),
        forecast("e", link, "pie"),
      ],
    );
    expect(result.map(({ consumed, remaining, reason }) => [consumed, remaining, reason])).toEqual([
      [8, 0, "matched"],
      [2, 6, "matched"],
      [0, 8, "no_stable_customer_reference"],
      [0, 8, "no_matching_commitment"],
      [0, 8, "no_matching_commitment"],
    ]);
  });

  it("reserves in-date stock for sales and keeps expired best-before stock available to production", () => {
    const date = "2026-12-02";
    const expired = { quantity: 2, lastUsableOn: null, lastDespatchableOn: today };
    const inDate = { quantity: 1, lastUsableOn: null, lastDespatchableOn: date };
    const [row] = buildMaterialPlan({
      today,
      items: [{ ...item("cake", 3), freeLots: [expired, inDate] }],
      needs: [{ ...need("cake", date, 1), source: "batch" }, need("cake", date, 2)],
      recipes: [],
      supply: [],
    });
    expect(row?.periods[0]).toMatchObject({ fromStock: 2, shortage: 1 });
  });

  it("holds linked supply for the reviewed bucket while showing the actual promise", () => {
    const due = "2026-12-09";
    const [row] = buildMaterialPlan({
      today,
      items: [item("flour")],
      needs: [need("flour", "2026-12-07", 4), need("flour", due, 6)],
      recipes: [],
      supply: [
        {
          itemId: "flour",
          date: "2026-12-02",
          coverageOn: due,
          quantity: 6,
          source: "purchase",
          reference: "PO-1",
          draft: true,
        },
      ],
    });
    expect(row?.periods.map(({ fromSupply, shortage }) => [fromSupply, shortage])).toEqual([
      [0, 4],
      [6, 0],
    ]);
    expect(row?.supply[0]).toMatchObject({ date: "2026-12-02", coverageOn: due, draft: true });
  });

  it("nets shared components in date order and cascades lead days", () => {
    const rows = buildMaterialPlan({
      today,
      items: [item("cake"), item("pie"), item("dough", 1), item("flour", 100, "2026-12-01")],
      needs: [need("cake", "2026-12-08", 2), need("pie", "2026-12-06", 1)],
      recipes: [
        recipe("cake", 3, "dough", 2),
        recipe("pie", 1, "dough", 1),
        recipe("dough", 2, "flour", 300),
      ],
      supply: [
        { itemId: "flour", date: "2026-12-03", quantity: 150, source: "purchase", reference: "PO-1" },
        { itemId: "flour", date: "2026-12-05", quantity: 1000, source: "purchase", reference: "PO-2" },
        { itemId: "flour", date: "2026-11-29", quantity: 1000, source: "purchase", reference: "PO-3" },
      ],
      makeDays: 2,
      buyDays: 6,
    });
    expect(rows.find((row) => row.itemId === "cake")?.periods[0]?.proposal).toMatchObject({
      action: "make",
      quantity: 3,
      releaseOn: "2026-12-06",
    });
    expect(
      rows.find((row) => row.itemId === "dough")?.periods.map((period) => period.proposal?.action),
    ).toEqual([undefined, "make"]);
    expect(rows.find((row) => row.itemId === "flour")?.periods[0]).toMatchObject({
      date: "2026-12-04",
      fromStock: 0,
      fromSupply: 150,
      proposal: { action: "buy", quantity: 150, releaseOn: "2026-11-28", late: true },
    });
  });

  it("marks every cyclic item for review and nets usable inventory first", () => {
    const rows = buildMaterialPlan({
      today,
      items: [item("a"), item("b"), item("c", 1), item("d")],
      supply: [],
      needs: [need("c", today, 2), need("d", today, 1)],
      recipes: [
        {
          ...recipe("a", 1, "b", 1),
          lines: [
            { itemId: "b", quantity: 1 },
            { itemId: "c", quantity: 1 },
          ],
        },
        recipe("b", 1, "a", 1),
        recipe("c", 1, "b", 1),
        recipe("d", 1, "d", 1),
      ],
    });
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.itemId === "c")?.periods[0]).toMatchObject({
      fromStock: 1,
      proposal: { action: "review", reason: "recipe_cycle", quantity: 1 },
    });
    expect(rows.find((row) => row.itemId === "d")?.periods[0]?.proposal?.reason).toBe("recipe_cycle");
  });

  it("keeps purchase conversion groups separated by facility when delivery location is omitted", () => {
    const groups = groupMaterialPurchases([
      {
        selection: {
          action: "buy",
          itemId: "i1",
          dueOn: today,
          requiredOn: today,
          supplierId: "s1",
          locationId: null,
          facilityId: "fac-a",
        },
      },
      {
        selection: {
          action: "buy",
          itemId: "i2",
          dueOn: today,
          requiredOn: today,
          supplierId: "s1",
          locationId: null,
          facilityId: "fac-a",
        },
      },
      {
        selection: {
          action: "buy",
          itemId: "i3",
          dueOn: today,
          requiredOn: today,
          supplierId: "s1",
          locationId: null,
          facilityId: "fac-b",
        },
      },
    ]);
    expect(groups.map((g) => g.map((x) => x.selection.itemId))).toEqual([["i1", "i2"], ["i3"]]);
  });
});
