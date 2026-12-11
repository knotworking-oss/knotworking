import {
  baseUnits,
  facilityCap,
  unitDimension,
  type FacilityAccess,
  type FacilityCreateInput,
  type FacilitySettingsUpdateInput,
  type FacilityUpdateInput,
} from "@knotworking/core";
import {
  facilities,
  lockWorkspaceLog,
  items,
  productionBatches,
  productionLines,
  recordChanges,
  stockBalances,
  stockLocations,
  stockLots,
  workspaces,
  type ChangeInput,
  type Database,
  type Executor,
} from "@knotworking/db";
import { and, asc, eq, gte, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { ApiError, notFound } from "../errors";
import { facilityPredicate } from "../middleware/facilities";

/** The facility row as clients see it (bootstrap, `GET /facilities`, the `facility` sync entity). */
export const facilityColumns = {
  id: facilities.id,
  code: facilities.code,
  name: facilities.name,
  kind: facilities.kind,
  status: facilities.status,
  region: facilities.region,
  address: facilities.address,
  phone: facilities.phone,
  timeZone: facilities.timeZone,
  revision: facilities.revision,
  createdAt: facilities.createdAt,
  updatedAt: facilities.updatedAt,
};
export type FacilityRow = Pick<typeof facilities.$inferSelect, keyof typeof facilityColumns>;

/** The workspace's live facilities, or one of them, limited to what `access` can see. */
export function facilityScope(workspaceId: string, access: FacilityAccess, facilityId?: string) {
  return and(
    eq(facilities.workspaceId, workspaceId),
    isNull(facilities.deletedAt),
    facilityId ? eq(facilities.id, facilityId) : undefined,
    facilityPredicate(access, facilities.id),
  );
}

/** The facilities a viewer can see, archived ones included, with the viewer's cap at each. */
export async function listVisibleFacilities(db: Executor, workspaceId: string, access: FacilityAccess) {
  const rows = await db
    .select(facilityColumns)
    .from(facilities)
    .where(facilityScope(workspaceId, access))
    .orderBy(asc(facilities.code));
  return rows.map((row) => ({ ...row, cap: facilityCap(access, row.id) ?? "read" }));
}

/** One visible facility with the viewer's cap, or `404` (invisible facilities don't reveal they exist). */
export async function getVisibleFacility(
  db: Executor,
  workspaceId: string,
  access: FacilityAccess,
  id: string,
) {
  const [row] = await db
    .select(facilityColumns)
    .from(facilities)
    .where(facilityScope(workspaceId, access, id));
  if (!row) throw notFound("Facility");
  return { ...row, cap: facilityCap(access, row.id) ?? "read" };
}

const duplicate = () => new ApiError(409, "duplicate_facility_code", "A facility already uses that code");
const isUniqueViolation = (error: unknown) => {
  for (let e: any = error, depth = 0; e && depth < 5; e = e.cause, depth++)
    if (e.code === "23505") return true;
  return false;
};

/** A facility change for the sync log, stamped with the facility itself. */
const facilityChange = (row: FacilityRow): ChangeInput => ({
  entity: "facility",
  entityId: row.id,
  action: "upsert",
  data: { ...row },
  facilityId: row.id,
});

/** Creates a facility (admins). New facilities are invisible to `selected` members until granted. */
export async function createFacility(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: FacilityCreateInput,
): Promise<FacilityRow> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(facilities)
      .values({ ...input, workspaceId })
      .onConflictDoNothing({ target: [facilities.workspaceId, facilities.code] })
      .returning(facilityColumns);
    if (!row) throw duplicate();
    await recordChanges(tx, workspaceId, actorId, [facilityChange(row)]);
    return row;
  });
}

/**
 * Changes a facility's attributes, or archives or restores it (admins). The primary facility can't
 * be archived. Archiving or restoring also records `facility_scope`, stamped with the facility, so
 * the open clients that see it fetch a new snapshot (the switcher and pickers change).
 */
export async function updateFacility(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: FacilityUpdateInput,
): Promise<FacilityRow> {
  try {
    return await db.transaction(async (tx) => {
      await lockWorkspaceLog(tx, workspaceId);
      const [current] = await tx
        .select({ status: facilities.status, primary: workspaces.primaryFacilityId })
        .from(facilities)
        .innerJoin(workspaces, eq(workspaces.id, facilities.workspaceId))
        .where(
          and(eq(facilities.workspaceId, workspaceId), eq(facilities.id, id), isNull(facilities.deletedAt)),
        )
        .for("update", { of: facilities });
      if (!current) throw notFound("Facility");
      if (input.status === "archived" && current.primary === id) {
        throw new ApiError(
          409,
          "primary_facility_archived",
          "Choose another primary facility before archiving this one",
        );
      }
      const [row] = await tx
        .update(facilities)
        .set({ ...input, revision: sql`${facilities.revision} + 1`, updatedAt: new Date() })
        .where(eq(facilities.id, id))
        .returning(facilityColumns);
      const changes = [facilityChange(row!)];
      if (input.status && input.status !== current.status) {
        changes.push({
          entity: "facility_scope",
          entityId: id,
          action: "upsert",
          data: { facilityId: id, reason: input.status === "archived" ? "archived" : "restored" },
          // Only the facility's viewers re-bootstrap; the rest never learn it exists.
          facilityId: id,
        });
      }
      await recordChanges(tx, workspaceId, actorId, changes);
      return row!;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw duplicate();
    throw error;
  }
}

/** The workspace's facility settings: the primary facility (an active one) and the UI noun. */
export async function updateFacilitySettings(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: FacilitySettingsUpdateInput,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    if (input.primaryFacilityId) {
      const [facility] = await tx
        .select({ status: facilities.status })
        .from(facilities)
        .where(
          and(
            eq(facilities.workspaceId, workspaceId),
            eq(facilities.id, input.primaryFacilityId),
            isNull(facilities.deletedAt),
          ),
        );
      if (!facility) throw notFound("Facility");
      if (facility.status !== "active")
        throw new ApiError(409, "facility_archived", "An archived facility can't be the primary one");
    }
    const [row] = await tx
      .update(workspaces)
      .set({
        ...(input.primaryFacilityId ? { primaryFacilityId: input.primaryFacilityId } : {}),
        ...(input.facilityNoun !== undefined ? { facilityNoun: input.facilityNoun } : {}),
        updatedAt: new Date(),
      })
      .where(eq(workspaces.id, workspaceId))
      .returning();
    const { enabledModules: _enabledModules, ...publicWorkspace } = row!;
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "workspace", entityId: workspaceId, action: "upsert", data: publicWorkspace },
    ]);
    return { primaryFacilityId: row!.primaryFacilityId, facilityNoun: row!.facilityNoun };
  });
}

/** Report rows name their facility with these. */
export const facilityFields = { id: facilities.id, code: facilities.code, name: facilities.name };

export function facilityLocations(db: Database, workspaceId: string) {
  return db
    .select({
      id: stockLocations.id,
      name: stockLocations.name,
      facilityId: stockLocations.facilityId,
      defaulted: stockLocations.facilityDefaulted,
    })
    .from(stockLocations)
    .where(and(eq(stockLocations.workspaceId, workspaceId), isNull(stockLocations.deletedAt)))
    .orderBy(stockLocations.name, stockLocations.id);
}

export function facilityLines(db: Database, workspaceId: string) {
  return db
    .select({
      id: productionLines.id,
      name: productionLines.name,
      facilityId: productionLines.facilityId,
      defaulted: productionLines.facilityDefaulted,
    })
    .from(productionLines)
    .where(and(eq(productionLines.workspaceId, workspaceId), isNull(productionLines.deletedAt)))
    .orderBy(productionLines.name, productionLines.id);
}

export const facilityPageSize = 50;

export async function facilityStockReport(
  db: Database,
  workspaceId: string,
  access: FacilityAccess,
  facilityId: string | undefined,
  offset: number,
) {
  // Sum balances per facility and item before joining names: grouping the joined rows made the
  // all-facilities page scan every balance's join (388 ms against 25 ms at 500k rows).
  const totals = db
    .select({
      facilityId: stockLocations.facilityId,
      itemId: stockBalances.itemId,
      onHand: sql<string>`sum(${stockBalances.quantity})::text`.as("on_hand"),
    })
    .from(stockBalances)
    .innerJoin(
      stockLocations,
      and(
        eq(stockLocations.id, stockBalances.locationId),
        eq(stockLocations.workspaceId, workspaceId),
        isNull(stockLocations.deletedAt),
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
    .where(
      and(
        eq(stockBalances.workspaceId, workspaceId),
        ne(stockBalances.quantity, 0),
        facilityId ? eq(stockLocations.facilityId, facilityId) : undefined,
        facilityPredicate(access, stockLocations.facilityId),
      ),
    )
    .groupBy(stockLocations.facilityId, stockBalances.itemId)
    .as("totals");
  const rows = await db
    .select({
      facility: facilityFields,
      itemId: items.id,
      itemCode: items.code,
      itemName: items.name,
      unit: items.unit,
      onHand: totals.onHand,
    })
    .from(totals)
    .innerJoin(facilities, eq(facilities.id, totals.facilityId))
    .innerJoin(
      items,
      and(eq(items.id, totals.itemId), eq(items.workspaceId, workspaceId), isNull(items.deletedAt)),
    )
    .where(facilityScope(workspaceId, access, facilityId))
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

/**
 * Planned and in-progress batches by the facility they are made at (`production_batches.facility_id`:
 * their line's, or chosen for a batch on no line), with the line when there is one.
 */
export async function facilityProductionReport(
  db: Database,
  workspaceId: string,
  access: FacilityAccess,
  facilityId: string | undefined,
  from: string,
  to: string,
  offset: number,
) {
  // The page first, from batches and facilities alone (the batch facility index); names after,
  // for that page only.
  const page = await db
    .select({ id: productionBatches.id })
    .from(productionBatches)
    .innerJoin(facilities, eq(facilities.id, productionBatches.facilityId))
    .where(
      and(
        eq(productionBatches.workspaceId, workspaceId),
        isNull(productionBatches.deletedAt),
        facilityId ? eq(productionBatches.facilityId, facilityId) : undefined,
        facilityPredicate(access, productionBatches.facilityId),
        facilityScope(workspaceId, access, facilityId),
        gte(productionBatches.plannedOn, from),
        lte(productionBatches.plannedOn, to),
        inArray(productionBatches.status, ["planned", "in_progress"]),
      ),
    )
    .orderBy(productionBatches.plannedOn, facilities.code, productionBatches.batchCode, productionBatches.id)
    .limit(facilityPageSize + 1)
    .offset(offset);
  const ids = page.slice(0, facilityPageSize).map((r) => r.id);
  const details = ids.length
    ? await db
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
        .from(productionBatches)
        .innerJoin(facilities, eq(facilities.id, productionBatches.facilityId))
        .leftJoin(productionLines, eq(productionLines.id, productionBatches.lineId))
        .innerJoin(items, eq(items.id, productionBatches.outputItemId))
        .where(and(eq(productionBatches.workspaceId, workspaceId), inArray(productionBatches.id, ids)))
    : [];
  const byId = new Map(details.map((row) => [row.id, row]));
  return {
    from,
    to,
    nextOffset: page.length > facilityPageSize ? offset + facilityPageSize : null,
    rows: ids
      .map((id) => byId.get(id)!)
      .map(({ unit, ...row }) => ({ ...row, unit: baseUnits[unitDimension(unit)] })),
  };
}
