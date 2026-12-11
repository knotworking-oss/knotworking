import { createHash } from "node:crypto";
import {
  ALL_FACILITIES,
  addDays,
  buildMaterialPlan,
  consumeMaterialForecasts,
  isPickable,
  itemBaseUnit,
  lotLocationKey,
  materialPlanQuerySchema,
  netOfReservations,
  notPurchasableReason,
  roundQuantity,
  weekStart,
  type FacilityAccess,
  type MaterialNeed,
  type MaterialSupply,
  type PlanningSale,
} from "@knotworking/core";
import {
  demandLines,
  items,
  materialConversions,
  purchaseOrderLines,
  purchaseOrders,
  productionBatches,
  type Database,
  type Executor,
} from "@knotworking/db";
import { and, eq, gt, gte, inArray, isNull, lte, or } from "drizzle-orm";
import type { z } from "zod";
import { badRequest } from "../errors";
import { facilityPredicate, labelFacilityFilter, narrowFacilityAccess } from "../middleware/facilities";
import { getPlanningProduction, getPlanningRecipes } from "./ports/production";
import { planningSalesCommitments } from "./ports/sales";
import { itemSummary, pickCandidates } from "./ports/stock";
import { planningPurchaseSupply } from "./purchasing";
import { reservedVisible } from "./reservations-core";
import { workspaceToday } from "./time-zone";

export const materialPlanModules = ["sales", "stock", "production", "recipes", "purchasing"] as const;
type Query = z.infer<typeof materialPlanQuerySchema>;

function groupBy<T>(entries: readonly T[], key: (entry: T) => string) {
  const result = new Map<string, T[]>();
  for (const entry of entries) {
    const id = key(entry);
    const group = result.get(id);
    if (group) group.push(entry);
    else result.set(id, [entry]);
  }
  return result;
}

export async function getMaterialPlan(
  db: Database,
  workspaceId: string,
  query: Query,
  access: FacilityAccess = ALL_FACILITIES,
) {
  return db.transaction((tx) => projectMaterialPlan(tx, workspaceId, query, access), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

export async function projectMaterialPlan(
  tx: Executor,
  workspaceId: string,
  query: Query,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const today = await workspaceToday(tx, workspaceId);
  const to = query.to ?? addDays(today, 55);
  if (to < today || to > addDays(today, 365)) throw badRequest("Choose an end date within 365 days of today");

  const effective = narrowFacilityAccess(access, query.facilityIds);
  const poFac = facilityPredicate(effective, purchaseOrders.facilityId);
  const batchFac = facilityPredicate(effective, productionBatches.facilityId);
  const links = await tx
    .select({
      id: materialConversions.id,
      destinationId: materialConversions.destinationId,
      purchaseLineId: materialConversions.purchaseLineId,
      selection: materialConversions.selection,
    })
    .from(materialConversions)
    .leftJoin(
      purchaseOrderLines,
      and(
        eq(purchaseOrderLines.id, materialConversions.purchaseLineId),
        eq(purchaseOrderLines.workspaceId, workspaceId),
        isNull(purchaseOrderLines.deletedAt),
      ),
    )
    .leftJoin(
      purchaseOrders,
      and(
        eq(purchaseOrders.id, purchaseOrderLines.purchaseOrderId),
        eq(purchaseOrders.workspaceId, workspaceId),
        isNull(purchaseOrders.deletedAt),
      ),
    )
    .leftJoin(
      productionBatches,
      and(
        eq(productionBatches.id, materialConversions.destinationId),
        eq(productionBatches.workspaceId, workspaceId),
        isNull(productionBatches.deletedAt),
      ),
    )
    .where(
      and(
        eq(materialConversions.workspaceId, workspaceId),
        or(
          and(inArray(purchaseOrders.status, ["draft", "sent"]), poFac),
          and(inArray(productionBatches.status, ["planned", "in_progress"]), batchFac),
        ),
      ),
    );
  const poLinks = new Map(
    links.flatMap((link) => (link.purchaseLineId ? [[link.purchaseLineId, link] as const] : [])),
  );
  const batchLinks = new Map(
    links.flatMap((link) => (link.selection.action === "make" ? [[link.destinationId, link] as const] : [])),
  );
  const convertedSupply = (supply: MaterialSupply, link?: (typeof links)[number]): MaterialSupply => {
    if (!link || supply.itemId !== link.selection.itemId) return supply;
    // Commit the outstanding quantity to the reviewed bucket. An earlier period cannot draw
    // down this supply and cause the same proposal to be offered again.
    const due = link.selection.dueOn;
    return { ...supply, conversionId: link.id, coverageOn: due < today ? today : due };
  };
  const [forecasts, commitments, production, recipes] = await Promise.all([
    tx
      .select({
        id: demandLines.id,
        itemId: demandLines.itemId,
        quantity: demandLines.quantity,
        periodStart: demandLines.periodStart,
        externalRef: demandLines.externalRef,
      })
      .from(demandLines)
      .where(
        and(
          eq(demandLines.workspaceId, workspaceId),
          isNull(demandLines.deletedAt),
          gte(demandLines.periodStart, weekStart(today)),
          lte(demandLines.periodStart, to),
          gt(demandLines.quantity, 0),
          labelFacilityFilter(access, query.facilityIds, demandLines.facilityId),
        ),
      ),
    // Sales orders remain workspace-wide until Sales adopts facility scope in Phase 5.
    planningSalesCommitments(tx, workspaceId, to),
    getPlanningProduction(tx, workspaceId, today, to, [...batchLinks.keys()], effective),
    getPlanningRecipes(tx, workspaceId),
  ]);
  const forecastItems = new Set(forecasts.map((line) => line.itemId));
  const relevantItems = new Set([
    ...forecastItems,
    ...commitments.flatMap((line) => (line.itemId && line.outstanding > 0 ? [line.itemId] : [])),
    ...production.requirements.map((row) => row.itemId),
  ]);
  const recipesByItem = groupBy(recipes, (recipe) => recipe.itemId);
  for (const itemId of relevantItems) {
    const options = recipesByItem.get(itemId);
    if (options?.length === 1) {
      for (const line of options[0]!.lines) relevantItems.add(line.itemId);
    }
  }
  const itemIds = [...relevantItems];
  const opts = { itemIds, today };
  const [itemRows, candidates, reservations, purchases] = await Promise.all([
    itemIds.length
      ? tx
          .select()
          .from(items)
          .where(and(eq(items.workspaceId, workspaceId), inArray(items.id, itemIds)))
      : [],
    pickCandidates(tx, workspaceId, itemIds, effective),
    reservedVisible(tx, workspaceId, opts, effective),
    planningPurchaseSupply(tx, workspaceId, itemIds, [...poLinks.keys()], effective),
  ]);
  const held = reservations.byLot;
  const locationHeld = reservations.byLotLocation;
  const itemById = new Map(itemRows.map((item) => [item.id, item]));
  const planItem = (itemId: string) => {
    const item = itemById.get(itemId)!;
    return { ...itemSummary(item), baseUnit: itemBaseUnit(item) };
  };
  const warnings: string[] = [];
  const sales: PlanningSale[] = [];
  for (const line of commitments) {
    if (
      line.outstanding <= 0 &&
      (!line.itemId || !forecastItems.has(line.itemId) || line.forecastQuantity <= 0)
    )
      continue;
    const item = line.itemId ? itemById.get(line.itemId) : undefined;
    if (!item || !line.dueOn || line.baseUnit !== itemBaseUnit(item)) {
      warnings.push(`Sales line ${line.reference} / ${line.itemCode} needs a valid item, date and unit.`);
      continue;
    }
    sales.push({
      itemId: item.id,
      date: line.dueOn,
      quantity: line.outstanding,
      forecastQuantity: line.forecastQuantity,
      customerId: line.customerId,
      reference: line.reference,
      referenceId: line.lineId,
      sourceDocumentId: line.orderId,
    });
  }
  const forecastConsumption = consumeMaterialForecasts(sales, forecasts);
  const needs: MaterialNeed[] = [
    ...sales.map((line) => ({
      itemId: line.itemId,
      date: line.date,
      quantity: line.quantity,
      source: "sales" as const,
      reference: line.reference,
      ...(line.referenceId && { referenceId: line.referenceId }),
      ...(line.sourceDocumentId && { sourceDocumentId: line.sourceDocumentId }),
    })),
    ...forecastConsumption.map((line) => ({
      itemId: line.itemId,
      date: line.periodStart < today ? today : line.periodStart,
      quantity: line.remaining,
      source: "forecast" as const,
      reference: line.id,
      referenceId: line.id,
    })),
  ];

  const usable = candidates.filter((lot) => isPickable(lot, today));
  const free = netOfReservations(usable, held, locationHeld);
  const usableByItem = groupBy(usable, (lot) => lot.itemId);
  const freeByItem = groupBy(free, (lot) => lot.itemId);
  const usableByLot = groupBy(usable, (lot) => lot.lotId);
  const freeByLot = groupBy(free, (lot) => lot.lotId);
  const reservationsByBatchItem = groupBy(production.reservations, (r) => `${r.batchId}/${r.itemId}`);
  for (const requirement of production.requirements) {
    for (const batch of requirement.batches) {
      if (batch.outstanding === null) {
        warnings.push(
          `Batch ${batch.batchCode} has an unconvertible material quantity for ${itemById.get(requirement.itemId)?.code ?? requirement.itemId}.`,
        );
        continue;
      }
      const date = batch.plannedOn < today ? today : batch.plannedOn;
      const reservations = (
        reservationsByBatchItem.get(`${batch.batchId}/${requirement.itemId}`) ?? []
      ).filter((r) => !r.expiresOn || r.expiresOn >= date);
      let covered = 0;
      // Only credit holds that actually remove usable stock for this batch. Leave all other
      // batches' holds and allocated despatches in place when calculating the marginal amount.
      for (const [lotId, reservationsOnLot] of groupBy(reservations, (r) => r.lotId)) {
        const lot = usableByLot.get(lotId) ?? [];
        if (!lot.length || !isPickable(lot[0]!, date)) continue;
        let batchHeld = 0;
        const afterLocation = new Map(
          lot.map(({ locationId }) => {
            const key = lotLocationKey(lotId, locationId);
            return [key, locationHeld.get(key) ?? 0];
          }),
        );
        for (const reservation of reservationsOnLot) {
          const quantity = roundQuantity(reservation.quantity - reservation.fulfilledQuantity);
          if (quantity <= 0) continue;
          if (reservation.locationId) {
            const location = lot.find((entry) => entry.locationId === reservation.locationId);
            if (!location) continue;
            const key = lotLocationKey(lotId, reservation.locationId);
            afterLocation.set(key, Math.max(0, roundQuantity((afterLocation.get(key) ?? 0) - quantity)));
          }
          batchHeld = roundQuantity(batchHeld + quantity);
        }
        const after = netOfReservations(
          lot,
          new Map([[lotId, Math.max(0, roundQuantity((held.get(lotId) ?? 0) - batchHeld))]]),
          afterLocation,
        );
        const total = (balances: typeof lot) => balances.reduce((sum, entry) => sum + entry.quantity, 0);
        covered += Math.max(0, roundQuantity(total(after) - total(freeByLot.get(lotId) ?? [])));
      }
      needs.push({
        itemId: requirement.itemId,
        date: batch.plannedOn,
        source: "batch",
        quantity: Math.max(0, roundQuantity(batch.outstanding - covered)),
        reserved: Math.min(batch.outstanding, roundQuantity(covered)),
        reference: batch.batchCode,
        referenceId: batch.batchId,
        ...(batchLinks.has(batch.batchId) && { originConversionId: batchLinks.get(batch.batchId)!.id }),
      });
    }
  }
  const rows = buildMaterialPlan({
    today,
    items: itemRows
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((item) => ({
        id: item.id,
        active: item.status === "active" && item.deletedAt === null,
        conventionallyMade: notPurchasableReason(item) === "made_in_house",
        onHand: roundQuantity((usableByItem.get(item.id) ?? []).reduce((sum, lot) => sum + lot.quantity, 0)),
        freeLots: (freeByItem.get(item.id) ?? []).map((lot) => ({
          quantity: lot.quantity,
          lastUsableOn: lot.expiryType === "use_by" ? lot.expiresOn : null,
          lastDespatchableOn: lot.expiresOn,
        })),
      })),
    needs: needs.sort(
      (a, b) =>
        a.source.localeCompare(b.source) ||
        (a.referenceId ?? a.reference).localeCompare(b.referenceId ?? b.reference),
    ),
    recipes,
    supply: [
      ...purchases.flatMap(({ lineId, draft, ...supply }) => {
        const link = poLinks.get(lineId);
        if (draft && link?.selection.itemId !== supply.itemId) return [];
        return [convertedSupply({ ...supply, ...(draft && { draft }) }, link)];
      }),
      ...production.batches.map((batch) =>
        convertedSupply(
          {
            itemId: batch.outputItem.id,
            date: batch.plannedOn,
            quantity: roundQuantity(Math.max(0, batch.planned.base - batch.produced.base)),
            source: "batch" as const,
            reference: batch.batchCode,
            referenceId: batch.id,
          },
          batchLinks.get(batch.id),
        ),
      ),
    ],
    buyDays: query.buyDays,
    makeDays: query.makeDays,
  })
    .map((row) => ({ ...row, item: planItem(row.itemId) }))
    .sort((a, b) => a.item.code.localeCompare(b.item.code) || a.itemId.localeCompare(b.itemId));
  const plan = {
    today,
    to,
    warnings: warnings.sort(),
    rows,
    buyDays: query.buyDays ?? null,
    makeDays: query.makeDays ?? null,
    forecasts: forecastConsumption.map((line) => ({
      ...line,
      item: planItem(line.itemId),
    })),
  };
  return { ...plan, snapshot: createHash("sha256").update(JSON.stringify(plan)).digest("hex") };
}
