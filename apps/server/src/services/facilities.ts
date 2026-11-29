import { baseUnits, unitDimension } from "@knotworking/core";
import {
  facilities,
  facilityProductionLines,
  facilityStockLocations,
  facilityViewGrants,
  items,
  productionBatches,
  productionLines,
  stockBalances,
  stockLocations,
  stockLots,
  workspaceMembers,
  type Database,
} from "@knotworking/db";
import { alias } from "drizzle-orm/pg-core";
import { and, eq, exists, gte, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";

export function facilityScope(db: Database, workspaceId: string, viewerId?: string, facilityId?: string) {
  const grant = db
    .select({ id: facilityViewGrants.facilityId })
    .from(facilityViewGrants)
    .innerJoin(workspaceMembers, eq(workspaceMembers.id, facilityViewGrants.memberId))
    .where(
      and(
        eq(facilityViewGrants.facilityId, facilities.id),
        eq(workspaceMembers.workspaceId, workspaceId),
        viewerId ? eq(workspaceMembers.userId, viewerId) : undefined,
        isNull(workspaceMembers.deletedAt),
      ),
    );
  return and(
    eq(facilities.workspaceId, workspaceId),
    facilityId ? eq(facilities.id, facilityId) : undefined,
    viewerId ? exists(grant) : undefined,
  );
}

export const facilityFields = { id: facilities.id, code: facilities.code, name: facilities.name };

export function facilityLocations(db: Database, workspaceId: string) {
  return db
    .select({ id: stockLocations.id, name: stockLocations.name, facilityId: facilities.id })
    .from(stockLocations)
    .leftJoin(facilityStockLocations, eq(facilityStockLocations.locationId, stockLocations.id))
    .leftJoin(
      facilities,
      and(eq(facilities.id, facilityStockLocations.facilityId), eq(facilities.workspaceId, workspaceId)),
    )
    .where(and(eq(stockLocations.workspaceId, workspaceId), isNull(stockLocations.deletedAt)))
    .orderBy(stockLocations.name, stockLocations.id);
}

export function facilityLines(db: Database, workspaceId: string) {
  return db
    .select({ id: productionLines.id, name: productionLines.name, facilityId: facilities.id })
    .from(productionLines)
    .leftJoin(facilityProductionLines, eq(facilityProductionLines.lineId, productionLines.id))
    .leftJoin(
      facilities,
      and(eq(facilities.id, facilityProductionLines.facilityId), eq(facilities.workspaceId, workspaceId)),
    )
    .where(and(eq(productionLines.workspaceId, workspaceId), isNull(productionLines.deletedAt)))
    .orderBy(productionLines.name, productionLines.id);
}

export const facilityPageSize = 50;

export async function facilityStockReport(
  db: Database,
  workspaceId: string,
  viewerId: string | undefined,
  facilityId: string | undefined,
  offset: number,
) {
  const rows = await db
    .select({
      facility: facilityFields,
      itemId: items.id,
      itemCode: items.code,
      itemName: items.name,
      unit: items.unit,
      onHand: sql<string>`sum(${stockBalances.quantity})::text`,
    })
    .from(facilities)
    .innerJoin(facilityStockLocations, eq(facilityStockLocations.facilityId, facilities.id))
    .innerJoin(
      stockLocations,
      and(
        eq(stockLocations.id, facilityStockLocations.locationId),
        eq(stockLocations.workspaceId, workspaceId),
        isNull(stockLocations.deletedAt),
      ),
    )
    .innerJoin(
      stockBalances,
      and(
        eq(stockBalances.locationId, stockLocations.id),
        eq(stockBalances.workspaceId, workspaceId),
        ne(stockBalances.quantity, 0),
      ),
    )
    .innerJoin(
      stockLots,
      and(
        eq(stockLots.id, stockBalances.lotId),
        eq(stockLots.itemId, stockBalances.itemId),
        eq(stockLots.workspaceId, workspaceId),
        isNull(stockLots.deletedAt),
      ),
    )
    .innerJoin(
      items,
      and(eq(items.id, stockLots.itemId), eq(items.workspaceId, workspaceId), isNull(items.deletedAt)),
    )
    .where(facilityScope(db, workspaceId, viewerId, facilityId))
    .groupBy(facilities.id, items.id)
    .orderBy(facilities.code, items.code, items.id)
    .limit(facilityPageSize + 1)
    .offset(offset);
  return {
    nextOffset: rows.length > facilityPageSize ? offset + facilityPageSize : null,
    rows: rows
      .slice(0, facilityPageSize)
      .map(({ unit, ...row }) => ({ ...row, unit: baseUnits[unitDimension(unit)] })),
  };
}

export async function facilityProductionReport(
  db: Database,
  workspaceId: string,
  viewerId: string | undefined,
  facilityId: string | undefined,
  from: string,
  to: string,
  offset: number,
) {
  const outputLocation = alias(stockLocations, "facility_plan_output_location");
  const outputAssignment = alias(facilityStockLocations, "facility_plan_output_assignment");
  const rows = await db
    .select({
      facility: facilityFields,
      id: productionBatches.id,
      code: productionBatches.batchCode,
      lineName: productionLines.name,
      itemName: items.name,
      itemCode: items.code,
      unit: items.unit,
      plannedOn: productionBatches.plannedOn,
      plannedQuantity: productionBatches.plannedQuantity,
      status: productionBatches.status,
    })
    .from(facilities)
    .innerJoin(facilityProductionLines, eq(facilityProductionLines.facilityId, facilities.id))
    .innerJoin(
      productionLines,
      and(
        eq(productionLines.id, facilityProductionLines.lineId),
        eq(productionLines.workspaceId, workspaceId),
        isNull(productionLines.deletedAt),
      ),
    )
    .innerJoin(
      productionBatches,
      and(
        eq(productionBatches.lineId, productionLines.id),
        eq(productionBatches.workspaceId, workspaceId),
        isNull(productionBatches.deletedAt),
      ),
    )
    .innerJoin(
      items,
      and(
        eq(items.id, productionBatches.outputItemId),
        eq(items.workspaceId, workspaceId),
        isNull(items.deletedAt),
      ),
    )
    .leftJoin(
      outputLocation,
      and(
        eq(outputLocation.id, productionBatches.outputLocationId),
        eq(outputLocation.workspaceId, workspaceId),
        isNull(outputLocation.deletedAt),
      ),
    )
    .leftJoin(outputAssignment, eq(outputAssignment.locationId, outputLocation.id))
    .where(
      and(
        facilityScope(db, workspaceId, viewerId, facilityId),
        gte(productionBatches.plannedOn, from),
        lte(productionBatches.plannedOn, to),
        inArray(productionBatches.status, ["planned", "in_progress"]),
        or(isNull(productionBatches.outputLocationId), eq(outputAssignment.facilityId, facilities.id)),
      ),
    )
    .orderBy(productionBatches.plannedOn, facilities.code, productionBatches.batchCode, productionBatches.id)
    .limit(facilityPageSize + 1)
    .offset(offset);
  return {
    from,
    to,
    nextOffset: rows.length > facilityPageSize ? offset + facilityPageSize : null,
    rows: rows
      .slice(0, facilityPageSize)
      .map(({ unit, ...row }) => ({ ...row, unit: baseUnits[unitDimension(unit)] })),
  };
}
