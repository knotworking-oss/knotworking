import { z } from "zod";
import { unitCodes, type UnitCode } from "./items";
import { facilityIdsQuery } from "./stock";

const id = z.uuid();
const quantity = z.number().positive().max(1_000_000_000);
const unit = z.enum(unitCodes);
const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\x00-\x1f\p{Surrogate}]+$/u, "Use text without control characters");
export const retailReasonSchema = text(240);
export const retailListQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  facilityIds: facilityIdsQuery,
});
export const retailInputSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("waste"),
      itemId: id,
      quantity,
      unit,
      reason: retailReasonSchema,
      facilityId: id.optional(),
      locationId: id.optional(),
      lotId: id.optional(),
      locationLabel: text(120).optional(),
    })
    .refine((row) => !row.lotId || row.locationId, "Choose a stock location for the lot"),
  z.object({
    kind: z.literal("pos_import"),
    source: text(100).toLowerCase(),
    csv: z.string().min(1).max(256_000),
    mapping: z
      .array(z.object({ sku: text(100).toLowerCase(), itemId: id }))
      .max(500)
      .default([]),
    facilityId: id.optional(),
    locationId: id.optional(),
  }),
  z.object({
    kind: z.literal("count"),
    lotId: id,
    locationId: id,
    facilityId: id.optional(),
    unit,
    quantity: z.number().min(0).max(1_000_000_000),
    reason: retailReasonSchema,
  }),
]);
export const retailApplySchema = z.object({
  input: retailInputSchema,
  commandId: id.toLowerCase(),
  review: z.string().regex(/^[a-f0-9]{64}$/),
});
export type RetailInput = z.infer<typeof retailInputSchema>;
export type RetailKind = RetailInput["kind"];

export interface RetailAllocation {
  lotId: string;
  lotCode: string;
  quantity: number;
  pastBestBefore: boolean;
}

export interface RetailLine {
  row: number;
  externalId?: string;
  soldOn?: string;
  sku?: string;
  itemId: string;
  itemCode: string;
  itemName: string;
  quantity: number;
  unit: UnitCode;
  baseQuantity: number;
  baseUnit: UnitCode;
  costUnit: UnitCode;
  unitCost: number | null;
  cost: number | null;
  revenue: number | null;
  duplicate?: boolean;
  expected?: number;
  allocations: RetailAllocation[];
}

export interface RetailReview {
  currency: string;
  source: string | null;
  reason: string | null;
  locationId: string | null;
  locationName: string | null;
  locationLabel: string | null;
  lines: RetailLine[];
  errors: { row: number; message: string }[];
}

export function retailItemTotals(lines: RetailLine[]) {
  const totals = new Map<
    string,
    {
      itemId: string;
      itemCode: string;
      itemName: string;
      baseUnit: UnitCode;
      quantity: number;
      revenue: number;
      knownCost: number;
      unknownCost: boolean;
      grossProfit: number | null;
    }
  >();
  for (const line of lines) {
    if (line.duplicate || line.revenue === null) continue;
    let item = totals.get(line.itemId);
    if (!item) {
      item = {
        itemId: line.itemId,
        itemCode: line.itemCode,
        itemName: line.itemName,
        baseUnit: line.baseUnit,
        quantity: 0,
        revenue: 0,
        knownCost: 0,
        unknownCost: false,
        grossProfit: null,
      };
      totals.set(line.itemId, item);
    }
    item.quantity += Math.round(line.baseQuantity * 10_000);
    item.revenue += Math.round(line.revenue * 100);
    item.knownCost += Math.round((line.cost ?? 0) * 100);
    item.unknownCost ||= line.cost === null;
  }
  return [...totals.values()].map((item) => ({
    ...item,
    quantity: item.quantity / 10_000,
    revenue: item.revenue / 100,
    knownCost: item.knownCost / 100,
    grossProfit: item.unknownCost ? null : (item.revenue - item.knownCost) / 100,
  }));
}
