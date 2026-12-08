import { z } from "zod";
import { currencyDigits, currencySchema } from "./currency";

export const expenseStatuses = ["draft", "submitted", "approved", "rejected", "paid"] as const;
export type ExpenseStatus = (typeof expenseStatuses)[number];

const uuid = z.uuid().toLowerCase();
const label = z.string().trim().min(1).max(100);
const description = z.string().trim().min(1).max(200);
const money = z
  .string()
  .trim()
  .regex(/^(0|[1-9]\d{0,7})(\.\d{1,4})?$/, "Enter a nonnegative decimal amount");
const rate = z
  .string()
  .trim()
  .regex(/^(0|[1-9]\d{0,3})(\.\d{1,4})?$/, "Enter a nonnegative rate");
const percent = rate.refine((value) => Number(value) <= 100, "Tax rate must be between 0 and 100");
const mileageDistance = z
  .string()
  .trim()
  .regex(/^(0|[1-9]\d{0,4})(\.\d{1,3})?$/)
  .refine((value) => Number(value) > 0, "Enter a positive distance");

const category = z.strictObject({ id: uuid, name: label, taxRate: percent, accountCode: label });
const mileageRate = z.strictObject({
  vehicle: label,
  unit: z.enum(["mi", "km"]),
  rate: rate.refine((value) => Number(value) > 0, "Enter a positive mileage rate"),
  currency: currencySchema,
});

export const expenseSettingsSchema = z
  .strictObject({ categories: category.array().max(100), mileageRates: mileageRate.array().max(50) })
  .refine((s) => new Set(s.categories.map((c) => c.id)).size === s.categories.length, {
    message: "Category IDs must be unique",
  })
  .refine((s) => new Set(s.categories.map((c) => c.name.toLowerCase())).size === s.categories.length, {
    message: "Category names must be unique",
  })
  .refine((s) => new Set(s.mileageRates.map((r) => r.vehicle.toLowerCase())).size === s.mileageRates.length, {
    message: "Vehicle types must be unique",
  });
export type ExpenseSettings = z.infer<typeof expenseSettingsSchema>;
export const expenseSettingsUpdateSchema = z.strictObject({
  revision: uuid.nullable(),
  settings: expenseSettingsSchema,
});

export const expenseClaimParamSchema = z.object({ id: uuid });
export const expenseClaimCreateSchema = z.strictObject({ title: label, currency: currencySchema });
export const expenseClaimUpdateSchema = z.strictObject({ title: label, revision: uuid });
export const expenseRevisionSchema = z.strictObject({ revision: uuid });
export const expenseClaimReviewSchema = z.discriminatedUnion("decision", [
  z.strictObject({ decision: z.literal("approved"), revision: uuid }),
  z.strictObject({ decision: z.literal("rejected"), revision: uuid, reason: description }),
]);
export const expenseClaimPaySchema = z.strictObject({ revision: uuid, paymentReference: label });

const lineFields = {
  date: z.iso.date(),
  categoryId: uuid,
  description,
  projectId: uuid.nullable().optional(),
  customerId: uuid.nullable().optional(),
};

export const expenseLineSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...lineFields, kind: z.literal("expense"), amount: money, tax: money.optional() }),
  z.strictObject({
    ...lineFields,
    kind: z.literal("mileage"),
    vehicle: label,
    distance: mileageDistance,
  }),
]);
export type ExpenseLineInput = z.infer<typeof expenseLineSchema>;
export const expenseLineWriteSchema = z.strictObject({ revision: uuid, line: expenseLineSchema });

export const expenseClaimListSchema = z.object({
  view: z.enum(["mine", "queue", "reviewed", "approved"]).default("mine"),
  before: uuid.optional(),
  q: z.string().trim().min(1).max(200).optional(),
});
export const expenseReportSchema = z
  .object({
    group: z.enum(["person", "category", "month"]).default("month"),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    offset: z.coerce.number().int().min(0).max(100000).default(0),
  })
  .refine((query) => !query.from || !query.to || query.from <= query.to, {
    message: "The start date must be on or before the end date",
  });
export const expensePreparePostingSchema = z.strictObject({
  connectionId: uuid,
  connectionRevision: z.number().int().positive(),
  taxKeys: z.record(uuid, label).refine((keys) => Object.keys(keys).length <= 100),
  reason: description,
});

/** Money and rates are exact decimals. Call only after validating that precision fits the scale. */
export function expenseUnits(value: string, scale: number): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(scale, "0"));
}

export function expenseDecimal(units: bigint, scale: number): string {
  if (!scale) return units.toString();
  const digits = units.toString().padStart(scale + 1, "0");
  return digits.slice(0, -scale) + "." + digits.slice(-scale);
}

const roundHalfUp = (numerator: bigint, denominator: bigint) => (numerator + denominator / 2n) / denominator;

export function expenseLineMoney(
  line: ExpenseLineInput,
  currency: string,
  taxRate: string,
  configuredRate?: string,
): { amount: string; tax: string } | null {
  const digits = currencyDigits(currency);
  const fits = (value: string) => (value.split(".")[1]?.length ?? 0) <= digits;
  if (line.kind === "expense" && (!fits(line.amount) || (line.tax !== undefined && !fits(line.tax))))
    return null;
  if (line.kind === "mileage" && configuredRate === undefined) return null;
  const net =
    line.kind === "expense"
      ? expenseUnits(line.amount, digits)
      : roundHalfUp(
          expenseUnits(line.distance, 3) * expenseUnits(configuredRate!, 4) * 10n ** BigInt(digits),
          10000000n,
        );
  if (net === 0n) return null;
  const tax =
    line.kind === "expense" && line.tax !== undefined
      ? expenseUnits(line.tax, digits)
      : roundHalfUp(net * expenseUnits(taxRate, 4), 1000000n);
  return { amount: expenseDecimal(net, digits), tax: expenseDecimal(tax, digits) };
}
