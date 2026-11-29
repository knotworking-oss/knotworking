import {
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
  type MaterialNeed,
  type PlanningSale,
} from "@knotworking/core";
import { demandLines, items, type Database } from "@knotworking/db";
import { and, eq, gt, gte, inArray, isNull, lte } from "drizzle-orm";
import type { z } from "zod";
import { badRequest } from "../errors";
import { getPlanningProduction, getPlanningRecipes } from "./ports/production";
import { planningSalesCommitments } from "./ports/sales";
import { itemSummary, pickCandidates } from "./ports/stock";
import { planningPurchaseSupply } from "./purchasing";
import { reservedByLot, reservedByLotLocation } from "./reservations-core";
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

export async function getMaterialPlan(db: Database, workspaceId: string, query: Query) {
  return db.transaction(
    async (tx) => {
      const today = await workspaceToday(tx, workspaceId);
      const to = query.to ?? addDays(today, 55);
      if (to < today || to > addDays(today, 365))
        throw badRequest("Choose an end date within 365 days of today");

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
            ),
          ),
        planningSalesCommitments(tx, workspaceId, to),
        getPlanningProduction(tx, workspaceId, today, to),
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
      const [itemRows, candidates, held, locationHeld, purchases] = await Promise.all([
        itemIds.length
          ? tx
              .select()
              .from(items)
              .where(and(eq(items.workspaceId, workspaceId), inArray(items.id, itemIds)))
          : [],
        pickCandidates(tx, workspaceId, itemIds),
        reservedByLot(tx, workspaceId, opts),
        reservedByLotLocation(tx, workspaceId, opts),
        planningPurchaseSupply(tx, workspaceId, itemIds),
      ]);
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
        })),
        ...forecastConsumption.map((line) => ({
          itemId: line.itemId,
          date: line.periodStart < today ? today : line.periodStart,
          quantity: line.remaining,
          source: "forecast" as const,
          reference: line.id,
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
          });
        }
      }
      const rows = buildMaterialPlan({
        today,
        items: itemRows.map((item) => ({
          id: item.id,
          active: item.status === "active" && item.deletedAt === null,
          conventionallyMade: notPurchasableReason(item) === "made_in_house",
          onHand: roundQuantity(
            (usableByItem.get(item.id) ?? []).reduce((sum, lot) => sum + lot.quantity, 0),
          ),
          freeLots: (freeByItem.get(item.id) ?? []).map((lot) => ({
            quantity: lot.quantity,
            lastUsableOn: lot.expiryType === "use_by" ? lot.expiresOn : null,
            lastDespatchableOn: lot.expiresOn,
          })),
        })),
        needs,
        recipes,
        supply: [
          ...purchases,
          ...production.batches.map((batch) => ({
            itemId: batch.outputItem.id,
            date: batch.plannedOn,
            quantity: roundQuantity(Math.max(0, batch.planned.base - batch.produced.base)),
            source: "batch" as const,
            reference: batch.batchCode,
          })),
        ],
        buyDays: query.buyDays,
        makeDays: query.makeDays,
      })
        .map((row) => ({ ...row, item: planItem(row.itemId) }))
        .sort((a, b) => a.item.code.localeCompare(b.item.code));
      return {
        today,
        to,
        warnings,
        rows,
        buyDays: query.buyDays ?? null,
        makeDays: query.makeDays ?? null,
        forecasts: forecastConsumption.map((line) => ({
          ...line,
          item: planItem(line.itemId),
        })),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
