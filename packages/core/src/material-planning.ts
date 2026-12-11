import { z } from "zod";
import { weekStart } from "./demand";
import { addDays, facilityIdsQuery } from "./stock";
import { roundQuantity, type UnitCode } from "./items";

const leadDays = z
  .string()
  .regex(/^\d{1,3}$/)
  .transform(Number)
  .pipe(z.number().int().max(365));

export const materialPlanQuerySchema = z.object({
  to: z.iso.date().optional(),
  buyDays: leadDays.optional(),
  makeDays: leadDays.optional(),
  facilityIds: facilityIdsQuery,
});

export interface MaterialNeed {
  itemId: string;
  date: string;
  quantity: number;
  reserved?: number;
  source: "sales" | "forecast" | "batch" | "recipe";
  reference: string;
  referenceId?: string;
  sourceDocumentId?: string;
  originConversionId?: string;
  parentProposal?: { itemId: string; date: string; recipeVersionId: string };
}

export interface PlanningForecast {
  id: string;
  itemId: string;
  periodStart: string;
  quantity: number;
  externalRef: string | null;
}

export type PlanningSale = Omit<MaterialNeed, "source"> & { customerId: string; forecastQuantity: number };

export function consumeMaterialForecasts(
  sales: readonly PlanningSale[],
  forecasts: readonly PlanningForecast[],
) {
  const key = (itemId: string, customerId: string, week: string) => `${itemId}/${customerId}/${week}`;
  const commitments = new Map<string, number>();
  for (const sale of sales) {
    const k = key(sale.itemId, sale.customerId, weekStart(sale.date));
    commitments.set(k, roundQuantity((commitments.get(k) ?? 0) + sale.forecastQuantity));
  }

  return [...forecasts]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((forecast) => {
      const customerId = /^sales-customer:([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i
        .exec(forecast.externalRef ?? "")?.[1]
        ?.toLowerCase();
      const k = customerId ? key(forecast.itemId, customerId, forecast.periodStart) : null;
      const available = k ? (commitments.get(k) ?? 0) : 0;
      const consumed = Math.min(available, forecast.quantity);
      if (k) commitments.set(k, roundQuantity(available - consumed));
      return {
        id: forecast.id,
        itemId: forecast.itemId,
        periodStart: forecast.periodStart,
        quantity: forecast.quantity,
        consumed,
        remaining: roundQuantity(forecast.quantity - consumed),
        reason: customerId
          ? consumed
            ? "matched"
            : "no_matching_commitment"
          : "no_stable_customer_reference",
      };
    });
}

export interface MaterialSupply {
  itemId: string;
  date: string | null;
  quantity: number;
  source: "purchase" | "batch";
  reference: string;
  referenceId?: string;
  conversionId?: string;
  coverageOn?: string;
  draft?: boolean;
}

export interface PlanningRecipe {
  id: string;
  versionId: string;
  code: string;
  itemId: string;
  yield: number | null;
  lines: { itemId: string; quantity: number | null }[];
}

interface PlanningItem {
  id: string;
  active: boolean;
  conventionallyMade: boolean;
  onHand: number;
  freeLots: { quantity: number; lastUsableOn: string | null; lastDespatchableOn?: string | null }[];
}

const needsDespatchableStock = (need: MaterialNeed) => need.source === "sales" || need.source === "forecast";

interface Proposal {
  action: "buy" | "make" | "review";
  quantity: number;
  releaseOn: string | null;
  late: boolean;
  recipe?: { id: string; versionId: string; code: string; batches: number };
  reason?: "inactive_item" | "recipe_choice" | "missing_recipe" | "invalid_recipe" | "recipe_cycle";
}

const append = <T>(map: Map<string, T[]>, id: string, value: T) => {
  const entries = map.get(id);
  if (entries) entries.push(value);
  else map.set(id, [value]);
};

/** Plan parent items before their components, so every component sees all dated needs together. */
export function buildMaterialPlan(input: {
  today: string;
  items: readonly PlanningItem[];
  needs: readonly MaterialNeed[];
  supply: readonly MaterialSupply[];
  recipes: readonly PlanningRecipe[];
  buyDays?: number | undefined;
  makeDays?: number | undefined;
}) {
  const needs = new Map<string, MaterialNeed[]>();
  const supply = new Map<string, MaterialSupply[]>();
  const recipes = new Map<string, PlanningRecipe[]>();
  const items = new Map(input.items.map((item) => [item.id, item]));
  for (const need of input.needs) if (need.quantity > 0 || need.reserved) append(needs, need.itemId, need);
  for (const receipt of input.supply) if (receipt.quantity > 0) append(supply, receipt.itemId, receipt);
  for (const recipe of input.recipes) append(recipes, recipe.itemId, recipe);

  const selected = new Map<string, PlanningRecipe>();
  const blocked = new Map<string, NonNullable<Proposal["reason"]>>();
  for (const item of input.items) {
    const options = recipes.get(item.id) ?? [];
    const recipe = options[0];
    if (!item.active) blocked.set(item.id, "inactive_item");
    else if (options.length > 1) blocked.set(item.id, "recipe_choice");
    else if (!recipe && item.conventionallyMade) blocked.set(item.id, "missing_recipe");
    else if (recipe) {
      if (
        !recipe.yield ||
        recipe.yield <= 0 ||
        !recipe.lines.length ||
        recipe.lines.some((line) => !line.quantity || line.quantity <= 0 || !items.get(line.itemId)?.active)
      )
        blocked.set(item.id, "invalid_recipe");
      else selected.set(item.id, recipe);
    }
  }

  const ordered: string[] = [];
  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  function visit(id: string) {
    const index = indices.size;
    indices.set(id, index);
    lowLinks.set(id, index);
    stack.push(id);
    onStack.add(id);
    const lines = selected.get(id)?.lines ?? [];
    for (const line of lines) {
      if (!indices.has(line.itemId)) {
        visit(line.itemId);
        lowLinks.set(id, Math.min(lowLinks.get(id)!, lowLinks.get(line.itemId)!));
      } else if (onStack.has(line.itemId)) {
        lowLinks.set(id, Math.min(lowLinks.get(id)!, indices.get(line.itemId)!));
      }
    }
    if (lowLinks.get(id) !== index) return;
    // A strongly connected component with multiple items, or a self-edge, is a recipe cycle.
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
    } while (member !== id);
    if (component.length > 1 || lines.some((line) => line.itemId === id)) {
      for (const itemId of component) blocked.set(itemId, "recipe_cycle");
    }
    ordered.push(...component);
  }
  for (const id of items.keys()) if (!indices.has(id)) visit(id);

  const rows = [];
  for (const id of ordered.reverse()) {
    const item = items.get(id)!;
    const itemNeeds = needs.get(id);
    if (!itemNeeds?.length) continue;
    const lots = [...item.freeLots]
      .sort((a, b) =>
        (a.lastDespatchableOn ?? a.lastUsableOn ?? "9999").localeCompare(
          b.lastDespatchableOn ?? b.lastUsableOn ?? "9999",
        ),
      )
      .map((lot) => ({ ...lot }));
    const free = roundQuantity(lots.reduce((sum, lot) => sum + lot.quantity, 0));
    const held = roundQuantity(Math.max(0, item.onHand - free));
    const receipts = (supply.get(id) ?? []).sort(
      (a, b) =>
        (a.date ?? "").localeCompare(b.date ?? "") ||
        a.reference.localeCompare(b.reference) ||
        a.source.localeCompare(b.source) ||
        a.quantity - b.quantity ||
        (a.referenceId ?? "").localeCompare(b.referenceId ?? ""),
    );
    const incoming = receipts
      .flatMap((receipt) => {
        const date = receipt.coverageOn ?? receipt.date;
        return date && date >= input.today ? [{ date, quantity: receipt.quantity }] : [];
      })
      .sort((a, b) => a.date.localeCompare(b.date));
    let nextReceipt = 0;
    let receiptsRemaining = 0;
    let surplusRemaining = 0;
    const periods = [];
    const byDate = new Map<string, MaterialNeed[]>();
    for (const need of itemNeeds) append(byDate, need.date < input.today ? input.today : need.date, need);

    for (const date of [...byDate.keys()].sort()) {
      const sources = byDate.get(date)!;
      const required = roundQuantity(sources.reduce((sum, need) => sum + need.quantity, 0));
      while (nextReceipt < incoming.length && incoming[nextReceipt]!.date <= date) {
        const receipt = incoming[nextReceipt++]!;
        receiptsRemaining = roundQuantity(receiptsRemaining + receipt.quantity);
      }
      // Give demand that must despatch stock first claim on lots it can still ship.
      let nextLot = 0;
      let despatch = true;
      const unmet = [...sources]
        .sort(
          (a, b) =>
            Number(needsDespatchableStock(b)) - Number(needsDespatchableStock(a)) ||
            a.date.localeCompare(b.date),
        )
        .map((source) => {
          const requiresDespatch = needsDespatchableStock(source);
          if (despatch !== requiresDespatch) {
            despatch = requiresDespatch;
            nextLot = 0;
          }
          let quantity = source.quantity;
          while (quantity > 0 && nextLot < lots.length) {
            const lot = lots[nextLot]!;
            if (
              !lot.quantity ||
              (lot.lastUsableOn && lot.lastUsableOn < date) ||
              (despatch && lot.lastDespatchableOn && lot.lastDespatchableOn < date)
            ) {
              nextLot++;
              continue;
            }
            const used = Math.min(quantity, lot.quantity);
            quantity = roundQuantity(quantity - used);
            lot.quantity = roundQuantity(lot.quantity - used);
          }
          return { date: source.date, quantity };
        });
      const quantity = roundQuantity(unmet.reduce((sum, source) => sum + source.quantity, 0));
      const fromStock = roundQuantity(required - quantity);
      const fromSupply = Math.min(quantity, receiptsRemaining);
      receiptsRemaining = roundQuantity(receiptsRemaining - fromSupply);
      const fromProposedSurplus = Math.min(roundQuantity(quantity - fromSupply), surplusRemaining);
      surplusRemaining = roundQuantity(surplusRemaining - fromProposedSurplus);
      const shortage = roundQuantity(quantity - fromSupply - fromProposedSurplus);
      let proposal: Proposal | null = null;
      if (shortage > 0) {
        // Today's bucket includes backlog. Give its oldest requirements first claim on cover.
        let covered = roundQuantity(fromSupply + fromProposedSurplus);
        let needBy = date;
        for (const source of unmet.sort((a, b) => a.date.localeCompare(b.date))) {
          covered = roundQuantity(covered - source.quantity);
          if (covered < 0) {
            needBy = source.date;
            break;
          }
        }
        const reason = blocked.get(id);
        const recipe = selected.get(id);
        if (reason) {
          proposal = { action: "review", quantity: shortage, releaseOn: null, late: false, reason };
        } else if (recipe) {
          const batches = Math.ceil(Math.round(shortage * 10000) / Math.round(recipe.yield! * 10000));
          const releaseOn = input.makeDays === undefined ? null : addDays(needBy, -input.makeDays);
          proposal = {
            action: "make",
            quantity: roundQuantity(batches * recipe.yield!),
            releaseOn,
            late: releaseOn !== null && releaseOn < input.today,
            recipe: { id: recipe.id, versionId: recipe.versionId, code: recipe.code, batches },
          };
          surplusRemaining = roundQuantity(surplusRemaining + proposal.quantity - shortage);
          for (const line of recipe.lines) {
            append(needs, line.itemId, {
              itemId: line.itemId,
              date: releaseOn ?? date,
              quantity: roundQuantity(line.quantity! * batches),
              source: "recipe",
              reference: `${recipe.code} / ${date}`,
              parentProposal: { itemId: id, date, recipeVersionId: recipe.versionId },
            });
          }
        } else {
          const releaseOn = input.buyDays === undefined ? null : addDays(needBy, -input.buyDays);
          proposal = {
            action: "buy",
            quantity: shortage,
            releaseOn,
            late: releaseOn !== null && releaseOn < input.today,
          };
        }
      }
      periods.push({ date, sources, fromStock, fromSupply, fromProposedSurplus, shortage, proposal });
    }
    rows.push({ itemId: id, onHand: item.onHand, held, free, periods, supply: receipts });
  }
  return rows;
}

const conversionSelection = {
  itemId: z.uuid(),
  dueOn: z.iso.date(),
  requiredOn: z.iso.date(),
  locationId: z.uuid().nullable(),
  facilityId: z.uuid().nullable().optional(),
};

export const materialConversionSchema = z
  .object({
    commandId: z.uuid(),
    snapshot: z.string().regex(/^[a-f0-9]{64}$/),
    query: materialPlanQuerySchema,
    selections: z
      .array(
        z.discriminatedUnion("action", [
          z.object({ ...conversionSelection, action: z.literal("buy"), supplierId: z.uuid() }),
          z.object({ ...conversionSelection, action: z.literal("make"), lineId: z.uuid().nullable() }),
        ]),
      )
      .min(1)
      .max(50),
  })
  .superRefine(({ selections }, ctx) => {
    const unique = new Set(selections.map(({ itemId, dueOn }) => `${itemId}/${dueOn}`));
    if (unique.size !== selections.length)
      ctx.addIssue({ code: "custom", path: ["selections"], message: "Select each proposal once" });
  });

export type MaterialConversionInput = z.infer<typeof materialConversionSchema>;
export type MaterialSelection = MaterialConversionInput["selections"][number];

/** Each proposal keeps its own purchase line. Group only matching supplier, location and date. */
export function groupMaterialPurchases<
  T extends { selection: Extract<MaterialSelection, { action: "buy" }> },
>(purchases: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const purchase of purchases) {
    const { supplierId, requiredOn, locationId, facilityId } = purchase.selection;
    append(groups, `${supplierId}/${requiredOn}/${locationId ?? ""}/${facilityId ?? ""}`, purchase);
  }
  return [...groups.values()];
}

export interface MaterialConversionLineage {
  itemId: string;
  itemCode: string;
  unit: UnitCode;
  dueOn: string;
  shortage: number;
  quantity: number;
  sources: MaterialNeed[];
  recipe?: NonNullable<Proposal["recipe"]> | undefined;
}
