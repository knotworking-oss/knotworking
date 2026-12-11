import { createHash } from "node:crypto";
import {
  ALL_FACILITIES,
  type FacilityAccess,
  CsvSyntaxError,
  itemBaseUnit,
  netOfReservations,
  parseCsv,
  pickFefo,
  retailItemTotals,
  roundQuantity,
  unitCodes,
  units,
  type RetailInput,
  type RetailKind,
  type RetailLine,
  type RetailReview,
  type UnitCode,
} from "@knotworking/core";
import {
  items,
  lockWorkspaceLog,
  recordChanges,
  retailRecords,
  retailSaleKeys,
  stockLocations,
  stockMovements,
  users,
  type Database,
  type Executor,
  type Transaction,
} from "@knotworking/db";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { assertFacilityAccess, facilityPredicate, narrowFacilityAccess } from "../middleware/facilities";
import { ApiError, badRequest, notFound } from "../errors";
import { assertActiveFacility, chooseNewFacility } from "./production-facilities";
import {
  findLocation,
  balanceAt,
  findActiveLocation,
  findItem,
  findLot,
  insertMovements,
  movementChange,
  pickCandidates,
  toBase,
} from "./ports/stock";
import { reservedByLot, reservedByLotLocation } from "./reservations-core";
import { workspaceToday } from "./time-zone";

type Scope = { id: string; currency: string; stockEnabled: boolean; access?: FacilityAccess };
type Item = typeof items.$inferSelect;
type Sale = {
  row: number;
  externalId: string;
  soldOn: string;
  sku: string;
  quantity: number;
  unit?: UnitCode;
  revenue: number;
};
type Context = { scope: Scope; kind: RetailKind };

export const retailDeductsStock = (input: RetailInput, stockEnabled: boolean) =>
  input.kind === "count" || (input.kind === "waste" ? Boolean(input.lotId) : stockEnabled);

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const requiredHeaders = ["external_id", "sold_on", "sku", "quantity", "revenue"];
const saleDate = z.iso.date();

function readSales(csv: string, today: string, errors: RetailReview["errors"]): Sale[] {
  let records: string[][];
  try {
    records = parseCsv(csv, undefined, { strict: true });
  } catch (error) {
    if (!(error instanceof CsvSyntaxError)) throw error;
    errors.push({ row: error.row, message: error.message });
    return [];
  }
  const [header, ...rows] = records;
  const columns = header?.map((field) => field.toLowerCase().trim()) ?? [];
  if (new Set(columns).size !== columns.length || requiredHeaders.some((name) => !columns.includes(name))) {
    errors.push({
      row: 1,
      message: "Expected unique headers external_id, sold_on, sku, quantity, revenue and optional unit",
    });
    return [];
  }
  const data = rows.flatMap((fields, i) =>
    fields.some((value) => value.trim()) ? [{ fields, row: i + 2 }] : [],
  );
  if (!data.length || data.length > 500) {
    errors.push({ row: 1, message: "Upload between 1 and 500 sale rows" });
    return [];
  }
  const sales: Sale[] = [];
  for (const { fields, row } of data) {
    const at = (key: string) => fields[columns.indexOf(key)]?.trim() ?? "";
    const externalId = at("external_id");
    const soldOn = at("sold_on");
    const sku = at("sku").toLowerCase();
    const quantity = at("quantity");
    const revenue = at("revenue");
    const unit = at("unit") as UnitCode;
    if (fields.length !== columns.length)
      errors.push({ row, message: "Column count differs from the header" });
    else if (!externalId || externalId.length > 160 || /[\x00-\x1f\p{Surrogate}]/u.test(externalId))
      errors.push({ row, message: "Enter a sale line ID of 1 to 160 characters" });
    else if (!saleDate.safeParse(soldOn).success || soldOn > today)
      errors.push({ row, message: "Use a sale date in YYYY-MM-DD format, today or earlier" });
    else if (!sku || sku.length > 100 || /[\x00-\x1f\p{Surrogate}]/u.test(sku))
      errors.push({ row, message: "Enter a SKU of 1 to 100 characters" });
    else if (!/^\d{1,10}(\.\d{1,4})?$/.test(quantity) || Number(quantity) <= 0 || Number(quantity) > 1e9)
      errors.push({
        row,
        message: "Quantity must be positive, at most 1 billion, with up to four decimal places",
      });
    else if (!/^\d{1,10}(\.\d{1,2})?$/.test(revenue))
      errors.push({ row, message: "Enter non-negative line revenue with up to two decimal places" });
    else if (unit && !unitCodes.includes(unit)) errors.push({ row, message: "Unknown unit code" });
    else
      sales.push({
        row,
        externalId,
        soldOn,
        sku,
        quantity: Number(quantity),
        revenue: Number(revenue),
        unit: unit || undefined,
      });
  }
  return sales;
}

function makeLine(item: Item, quantity: number, unit: UnitCode, row: number): RetailLine {
  const baseQuantity = toBase(quantity, unit, item, { max: 1e9 });
  const cost =
    item.standardCost === null
      ? null
      : roundQuantity((baseQuantity / units[item.unit].toBase) * item.standardCost, 2);
  if (cost !== null && cost >= 1e10) throw badRequest("Extended cost must be less than 10 billion");
  return {
    row,
    itemId: item.id,
    itemCode: item.code,
    itemName: item.name,
    quantity,
    unit,
    baseQuantity,
    baseUnit: itemBaseUnit(item),
    costUnit: item.unit,
    unitCost: item.standardCost,
    cost,
    revenue: null,
    allocations: [],
  };
}

async function freeAtLocation(
  db: Executor,
  workspaceId: string,
  itemIds: string[],
  locationId: string,
  today: string,
) {
  if (!itemIds.length) return [];
  const candidates = await pickCandidates(db, workspaceId, itemIds);
  const local = candidates.filter((lot) => lot.locationId === locationId);
  const lotIds = [...new Set(local.map((lot) => lot.lotId))];
  if (!lotIds.length) return [];
  const localLotIds = new Set(lotIds);
  const elsewhere = candidates.filter((lot) => lot.locationId !== locationId && localLotIds.has(lot.lotId));
  const held = await reservedByLot(db, workspaceId, { lotIds, today });
  const bound = await reservedByLotLocation(db, workspaceId, { lotIds, today });
  // A lot-wide hold can be covered by another location, after location-bound holds there.
  return netOfReservations([...elsewhere, ...local], held, bound).filter(
    (lot) => lot.locationId === locationId,
  );
}

const saleFingerprint = (line: RetailLine) =>
  hash([line.soldOn, line.sku, line.itemId, line.quantity, line.unit, line.revenue]);

async function planSales(
  db: Executor,
  scope: Scope,
  input: Extract<RetailInput, { kind: "pos_import" }>,
  today: string,
  review: RetailReview,
) {
  const sales = readSales(input.csv, today, review.errors);
  if (!sales.length) return;
  const mapping = new Map(input.mapping.map(({ sku, itemId }) => [sku, itemId]));
  if (mapping.size !== input.mapping.length) {
    review.errors.push({ row: 1, message: "Map each till SKU at most once" });
    return;
  }
  const codes = [...new Set(sales.filter((sale) => !mapping.has(sale.sku)).map((sale) => sale.sku))];
  const mappedIds = [...new Set(mapping.values())];
  const activeItems = await db
    .select()
    .from(items)
    .where(
      and(
        eq(items.workspaceId, scope.id),
        eq(items.status, "active"),
        isNull(items.deletedAt),
        sql`(${codes.length ? inArray(sql`lower(${items.code})`, codes) : sql`false`} or ${mappedIds.length ? inArray(items.id, mappedIds) : sql`false`})`,
      ),
    );
  const byCode = new Map(activeItems.map((item) => [item.code.toLowerCase(), item]));
  const byId = new Map(activeItems.map((item) => [item.id, item]));
  const existing = await db
    .select()
    .from(retailSaleKeys)
    .where(
      and(
        eq(retailSaleKeys.workspaceId, scope.id),
        eq(retailSaleKeys.source, input.source),
        inArray(retailSaleKeys.externalId, [...new Set(sales.map((sale) => sale.externalId))]),
      ),
    );
  const fingerprints = new Map(existing.map((sale) => [sale.externalId, sale.fingerprint]));
  for (const sale of sales) {
    try {
      const id = mapping.get(sale.sku);
      const item = id ? byId.get(id) : byCode.get(sale.sku);
      if (!item) throw badRequest(`SKU "${sale.sku}" needs a mapping to an active item`);
      const line = {
        ...makeLine(item, sale.quantity, sale.unit ?? item.unit, sale.row),
        externalId: sale.externalId,
        soldOn: sale.soldOn,
        sku: sale.sku,
        revenue: sale.revenue,
      };
      const fingerprint = saleFingerprint(line);
      const previous = fingerprints.get(sale.externalId);
      if (previous && previous !== fingerprint)
        throw badRequest(`Sale line ID "${sale.externalId}" has different data`);
      fingerprints.set(sale.externalId, fingerprint);
      review.lines.push({ ...line, duplicate: Boolean(previous) });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      review.errors.push({ row: sale.row, message: error.message });
    }
  }
  if (!scope.stockEnabled || !review.locationId) return;
  const stockLines = review.lines
    .filter((line) => !line.duplicate && byId.get(line.itemId)?.type !== "service")
    .sort((a, b) => a.soldOn!.localeCompare(b.soldOn!) || a.row - b.row);
  const free = await freeAtLocation(
    db,
    scope.id,
    [...new Set(stockLines.map((line) => line.itemId))],
    review.locationId,
    today,
  );
  const lotsByItem = new Map<string, typeof free>();
  for (const lot of free) {
    const lots = lotsByItem.get(lot.itemId) ?? [];
    lots.push(lot);
    lotsByItem.set(lot.itemId, lots);
  }
  let allocations = 0;
  for (const line of stockLines) {
    const pick = pickFefo(
      (lotsByItem.get(line.itemId) ?? []).filter((lot) => lot.receivedOn <= line.soldOn!),
      line.baseQuantity,
      today,
    );
    if (pick.shortfall > 0) {
      review.errors.push({
        row: line.row,
        message: `${line.itemCode}: short by ${pick.shortfall} ${line.baseUnit} of released, unreserved stock at this location`,
      });
      continue;
    }
    allocations += pick.allocations.length;
    if (allocations > 1000) {
      review.errors.push({
        row: line.row,
        message: "This import needs more than 1,000 stock movements. Split it into smaller files.",
      });
      break;
    }
    for (const { candidate, quantity, pastBestBefore } of pick.allocations) {
      candidate.quantity = roundQuantity(candidate.quantity - quantity);
      line.allocations.push({ lotId: candidate.lotId, lotCode: candidate.lotCode, quantity, pastBestBefore });
    }
  }
}

async function resolveRetailFacility(
  tx: Executor,
  scope: Scope,
  actorId: string,
  input: RetailInput,
): Promise<string> {
  const access = scope.access ?? ALL_FACILITIES;
  if (input.locationId) {
    if (input.facilityId) {
      assertFacilityAccess(access, input.facilityId, "write", "Facility");
      await assertActiveFacility(tx, scope.id, input.facilityId);
    }
    const location = await findLocation(tx, scope.id, input.locationId);
    assertFacilityAccess(access, location.facilityId, "write", "Location");
    if (input.facilityId && input.facilityId !== location.facilityId) {
      throw new ApiError(409, "facility_mismatch", "Choose a stock location at the selected facility");
    }
    await assertActiveFacility(tx, scope.id, location.facilityId);
    return location.facilityId;
  }
  const what =
    input.kind === "pos_import" ? "till import" : input.kind === "waste" ? "waste record" : "stock count";
  return chooseNewFacility(tx, scope.id, actorId, access, input.facilityId, what);
}

async function checkStoredRetailAccess(
  tx: Executor,
  scope: Scope,
  record: Pick<RecordRow, "facilityId" | "facilityDefaulted" | "review">,
) {
  const access = scope.access ?? ALL_FACILITIES;
  if (access.all) return;
  if (record.facilityDefaulted) throw notFound("Retail record");
  assertFacilityAccess(access, record.facilityId, "write", "Retail record");
  if (record.review.locationId) {
    const location = await findLocation(tx, scope.id, record.review.locationId);
    assertFacilityAccess(access, location.facilityId, "write", "Location");
  }
}

async function plan(db: Executor, scope: Scope, input: RetailInput) {
  const review: RetailReview = {
    currency: scope.currency,
    source: input.kind === "pos_import" ? input.source : null,
    reason: input.kind === "pos_import" ? null : input.reason,
    locationId: input.locationId ?? null,
    locationName: null,
    locationLabel: input.kind === "waste" ? (input.locationLabel ?? null) : null,
    lines: [],
    errors: [],
  };
  if (input.kind === "pos_import" && scope.stockEnabled && !input.locationId)
    review.errors.push({ row: 1, message: "Choose the location from which to deduct sales" });
  if (input.locationId)
    review.locationName = (
      await findActiveLocation(db, scope.id, input.locationId, scope.access ?? ALL_FACILITIES, "write")
    ).name;
  const today = await workspaceToday(db, scope.id);
  if (input.kind === "pos_import") await planSales(db, scope, input, today, review);
  else {
    const picked = input.lotId ? await findLot(db, scope.id, input.lotId) : undefined;
    const item = input.kind === "count" ? picked!.item : await findItem(db, scope.id, input.itemId);
    if (picked && picked.item.id !== item.id)
      throw badRequest("The lot does not belong to the selected item");
    const line = makeLine(item, input.quantity, input.unit, 1);
    if (picked && input.locationId) {
      const free = await freeAtLocation(db, scope.id, [item.id], input.locationId, today);
      const available = free.find((lot) => lot.lotId === picked.lot.id)?.quantity ?? 0;
      const expected = await balanceAt(db, picked.lot.id, input.locationId);
      const withdrawal =
        input.kind === "count" ? roundQuantity(expected - line.baseQuantity) : line.baseQuantity;
      if (input.kind === "count") line.expected = expected;
      if (withdrawal > available)
        review.errors.push({
          row: 1,
          message: `Only ${available} ${line.baseUnit} is free at this location`,
        });
      if (withdrawal !== 0)
        line.allocations.push({
          lotId: picked.lot.id,
          lotCode: picked.lot.lotCode,
          quantity: withdrawal,
          pastBestBefore: false,
        });
    }
    review.lines.push(line);
  }
  review.errors.sort((a, b) => a.row - b.row);
  return review;
}

export async function previewRetail(db: Database, scope: Scope, actorId: string, input: RetailInput) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, scope.id);
    const facilityId = await resolveRetailFacility(tx, scope, actorId, input);
    const preview = await plan(tx, scope, input);
    return {
      ...preview,
      facilityId,
      review: hash([input, facilityId, preview]),
      totals: retailItemTotals(preview.lines),
    };
  });
}

const recordFilter = ({ scope, kind }: Context, id?: string, facilityIds?: readonly string[]) => {
  const access = scope.access ?? ALL_FACILITIES;
  const scoped = narrowFacilityAccess(access, facilityIds);
  return and(
    eq(retailRecords.workspaceId, scope.id),
    eq(retailRecords.kind, kind),
    id ? eq(retailRecords.id, id) : undefined,
    !access.all ? eq(retailRecords.facilityDefaulted, false) : undefined,
    facilityPredicate(scoped, retailRecords.facilityId),
  );
};

type RecordRow = typeof retailRecords.$inferSelect;
export function retailResponse(record: RecordRow, stockReadable: boolean) {
  const { requestHash: _hash, facilityDefaulted: _defaulted, ...data } = record;
  return {
    ...data,
    review: stockReadable
      ? data.review
      : {
          ...data.review,
          locationId: null,
          locationName: null,
          lines: data.review.lines.map((line) => ({ ...line, allocations: [] })),
        },
    stockAffected: data.movementIds.length > 0,
    movementIds: stockReadable ? data.movementIds : [],
    reversalMovementIds: stockReadable ? data.reversalMovementIds : null,
    totals: data.reversedAt ? [] : retailItemTotals(data.review.lines),
  };
}

export async function retailHistory(
  db: Database,
  context: Context,
  offset: number,
  facilityIds?: readonly string[],
) {
  const records = await db
    .select()
    .from(retailRecords)
    .where(recordFilter(context, undefined, facilityIds))
    .orderBy(desc(retailRecords.appliedAt), desc(retailRecords.id))
    .limit(26)
    .offset(offset);
  const ids = [
    ...new Set(records.flatMap((record) => [record.actorId, record.reversedBy]).filter((id) => id !== null)),
  ];
  const people = ids.length
    ? await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids))
    : [];
  const names = new Map(people.map((person) => [person.id, person.name]));
  const access = context.scope.access ?? ALL_FACILITIES;
  let visibleLocations: Set<string> | undefined;
  if (!access.all) {
    const locationIds = [
      ...new Set(records.map((r) => r.review.locationId).filter((id): id is string => Boolean(id))),
    ];
    visibleLocations = new Set(
      locationIds.length
        ? (
            await db
              .select({ id: stockLocations.id })
              .from(stockLocations)
              .where(
                and(
                  eq(stockLocations.workspaceId, context.scope.id),
                  inArray(stockLocations.id, locationIds),
                  facilityPredicate(access, stockLocations.facilityId),
                ),
              )
          ).map((r) => r.id)
        : [],
    );
  }
  return records.map((record) => ({
    ...record,
    actorName: names.get(record.actorId ?? "") ?? null,
    reversedByName: names.get(record.reversedBy ?? "") ?? null,
    locationVisible:
      !visibleLocations || !record.review.locationId || visibleLocations.has(record.review.locationId),
  }));
}

export async function applyRetail(
  db: Database,
  scope: Scope,
  actorId: string,
  input: RetailInput,
  id: string,
  reviewed: string,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, scope.id);
    const requestHash = hash([input, reviewed]);
    const [existing] = await tx
      .select()
      .from(retailRecords)
      .where(and(eq(retailRecords.workspaceId, scope.id), eq(retailRecords.id, id)));
    if (existing) {
      await checkStoredRetailAccess(tx, scope, existing);
      if (existing.requestHash !== requestHash)
        throw new ApiError(
          409,
          "command_conflict",
          "This command ID was already used for a different request",
        );
      return existing;
    }
    const facilityId = await resolveRetailFacility(tx, scope, actorId, input);
    const review = await plan(tx, scope, input);
    if (review.errors.length || reviewed !== hash([input, facilityId, review]))
      throw new ApiError(
        409,
        "review_stale",
        "The record or stock changed. Preview again before applying.",
        review.errors,
      );
    const lines = review.lines.filter((line) => !line.duplicate);
    if (!lines.length) throw new ApiError(409, "no_new_sales", "Every sale line has already been imported");
    const movements = lines.flatMap((line) =>
      line.allocations.map((allocation) => ({
        lotId: allocation.lotId,
        itemId: line.itemId,
        locationId: review.locationId!,
        quantity: -allocation.quantity,
        type:
          input.kind === "count"
            ? ("stocktake" as const)
            : input.kind === "waste"
              ? ("waste" as const)
              : ("pos_sale" as const),
        reason: review.reason,
        reference: id,
        actorId,
      })),
    );
    const posted = movements.length ? await insertMovements(tx, scope.id, movements) : [];
    if (input.kind === "pos_import" && lines.length)
      await tx.insert(retailSaleKeys).values(
        lines.map((line) => ({
          workspaceId: scope.id,
          source: input.source,
          externalId: line.externalId!,
          fingerprint: saleFingerprint(line),
        })),
      );
    const [record] = await tx
      .insert(retailRecords)
      .values({
        workspaceId: scope.id,
        id,
        facilityId,
        facilityDefaulted: false,
        kind: input.kind,
        requestHash,
        review,
        actorId,
        movementIds: posted.map((row) => row.id),
      })
      .returning();
    await recordChanges(tx, scope.id, actorId, posted.map(movementChange));
    return record!;
  });
}

async function reverseStock(
  tx: Transaction,
  scope: Scope,
  actorId: string,
  record: RecordRow,
  reason: string,
) {
  if (!record.movementIds.length) return [];
  const originals = await tx
    .select()
    .from(stockMovements)
    .where(and(eq(stockMovements.workspaceId, scope.id), inArray(stockMovements.id, record.movementIds)));
  const access = scope.access ?? ALL_FACILITIES;
  if (!access.all) {
    for (const locId of new Set(originals.map((row) => row.locationId))) {
      const loc = await findLocation(tx, scope.id, locId);
      assertFacilityAccess(access, loc.facilityId, "write", "Location");
    }
  }
  const locationId = record.review.locationId!;
  const withdrawals = originals.filter((row) => row.quantity > 0);
  if (withdrawals.length) {
    const today = await workspaceToday(tx, scope.id);
    const free = await freeAtLocation(
      tx,
      scope.id,
      withdrawals.map((row) => row.itemId),
      locationId,
      today,
    );
    for (const row of withdrawals) {
      if ((free.find((lot) => lot.lotId === row.lotId)?.quantity ?? 0) < row.quantity)
        throw new ApiError(
          409,
          "stock_unavailable",
          "Stock added by this count has since been used or reserved",
        );
    }
  }
  const rows = await insertMovements(
    tx,
    scope.id,
    originals.map((row) => ({
      lotId: row.lotId,
      itemId: row.itemId,
      locationId: row.locationId,
      quantity: -row.quantity,
      type: row.type,
      actorId,
      reference: record.id,
      reason,
      reversesMovementId: row.id,
    })),
  );
  await recordChanges(tx, scope.id, actorId, rows.map(movementChange));
  return rows.map((row) => row.id);
}

export async function reverseRetail(
  db: Database,
  context: Context,
  actorId: string,
  id: string,
  reason: string,
  assertStockManage: () => void,
) {
  return db.transaction(async (tx) => {
    const { scope } = context;
    await lockWorkspaceLog(tx, scope.id);
    const [record] = await tx
      .select()
      .from(retailRecords)
      .where(
        and(
          eq(retailRecords.workspaceId, scope.id),
          eq(retailRecords.kind, context.kind),
          eq(retailRecords.id, id),
        ),
      );
    if (!record) throw notFound("Retail record");
    await checkStoredRetailAccess(tx, scope, record);
    if (record.movementIds.length) assertStockManage();
    if (record.reversedAt) {
      if (record.reversalReason !== reason)
        throw new ApiError(409, "already_reversed", "This record has already been reversed");
      return record;
    }
    const reversalMovementIds = await reverseStock(tx, scope, actorId, record, reason);
    const [updated] = await tx
      .update(retailRecords)
      .set({
        reversedAt: new Date(),
        reversedBy: actorId,
        reversalReason: reason,
        reversalMovementIds,
      })
      .where(
        and(
          eq(retailRecords.workspaceId, scope.id),
          eq(retailRecords.kind, context.kind),
          eq(retailRecords.id, id),
        ),
      )
      .returning();
    return updated!;
  });
}
