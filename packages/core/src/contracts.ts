import { z } from "zod";
import { currencySchema } from "./currency";
import { addDaysToIsoDate } from "./sops";

/**
 * Contracts (`contracts`): a register of customer, supplier and other contracts with their dates,
 * renewals and alerts. One row is one term: renewing records a successor term linked to the one it
 * renews. `expiring` and `expired` are never stored; they are derived from the dates on the
 * workspace's calendar (`contractStatus`). See docs/contracts.md.
 */

/** What a contract row stores. */
export const contractStoredStatuses = ["draft", "active", "terminated", "renewed"] as const;
export type ContractStoredStatus = (typeof contractStoredStatuses)[number];
/** What a contract reads as: an active term can also be expiring or expired. */
export const contractStatuses = ["draft", "active", "expiring", "expired", "terminated", "renewed"] as const;
export type ContractStatus = (typeof contractStatuses)[number];
export const contractStatusLabels = {
  draft: "Draft",
  active: "Active",
  expiring: "Expiring",
  expired: "Expired",
  terminated: "Terminated",
  renewed: "Renewed",
} satisfies Record<ContractStatus, string>;

export const contractTypes = [
  "sales",
  "supply",
  "service",
  "lease",
  "licence",
  "nda",
  "partnership",
  "other",
] as const;
export type ContractType = (typeof contractTypes)[number];
export const contractTypeLabels = {
  sales: "Sales",
  supply: "Supply",
  service: "Service",
  lease: "Lease",
  licence: "Licence",
  nda: "Non-disclosure",
  partnership: "Partnership",
  other: "Other",
} satisfies Record<ContractType, string>;

/** An active term reads as expiring this many days before its end (or from its notice deadline). */
export const CONTRACT_EXPIRING_DAYS = 30;
/** The sweep warns this many days before a notice deadline or an end date. */
export const CONTRACT_ALERT_DAYS = 30;
export const CONTRACT_MAX_NOTICE_DAYS = 3650;

/** The last day notice can be given: the end date less the notice period, or null. */
export function contractNoticeDeadline(c: {
  endDate: string | null;
  noticePeriodDays: number | null;
}): string | null {
  if (!c.endDate || c.noticePeriodDays == null) return null;
  return addDaysToIsoDate(c.endDate, -c.noticePeriodDays);
}

/** The first day an active term reads as expiring: its notice deadline or 30 days before its end. */
export function contractExpiringFrom(c: { endDate: string | null; noticePeriodDays: number | null }) {
  if (!c.endDate) return null;
  const warning = addDaysToIsoDate(c.endDate, -CONTRACT_EXPIRING_DAYS);
  const notice = contractNoticeDeadline(c);
  return notice && notice < warning ? notice : warning;
}

/** What a term reads as on `today` (an ISO date in the workspace's time zone). */
export function contractStatus(
  c: { status: ContractStoredStatus; endDate: string | null; noticePeriodDays: number | null },
  today: string,
): ContractStatus {
  if (c.status !== "active" || !c.endDate) return c.status;
  if (c.endDate < today) return "expired";
  const from = contractExpiringFrom(c);
  return from && from <= today ? "expiring" : "active";
}

const text = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => v || null)
    .nullable();
const notes = z.string().trim().max(10_000);
const amount = z
  .number()
  .finite()
  .min(0)
  .max(9_999_999_999)
  .transform((v) => Math.round(v * 100) / 100);
const noticePeriod = z.number().int().min(0).max(CONTRACT_MAX_NOTICE_DAYS);
const revision = { expectedRevision: z.number().int().positive() };

const partyIssue = {
  path: ["partyName"],
  message: "Choose a customer or supplier, or name the other party",
};
const datesIssue = { path: ["endDate"], message: "The end date can't be before the start date" };
const datesInOrder = (v: { startDate?: string | null; endDate?: string | null }) =>
  !v.startDate || !v.endDate || v.endDate >= v.startDate;

const contractFields = z.object({
  title: text(200),
  type: z.enum(contractTypes).default("other"),
  /** A customer of the register (needs Customers read access). */
  customerId: z.uuid().nullable().default(null),
  /** A supplier from Items (needs Items read access). */
  supplierId: z.uuid().nullable().default(null),
  /** The other party in words, when it isn't in a register (or to add detail). */
  partyName: optionalText(200).default(null),
  /** A member with Contracts access; default the person creating it. */
  ownerId: z.uuid().nullable().optional(),
  startDate: z.iso.date(),
  /** Null: open-ended (no expiry or notice alerts). */
  endDate: z.iso.date().nullable().default(null),
  autoRenew: z.boolean().default(false),
  /** Days before the end date by which notice must be given. */
  noticePeriodDays: noticePeriod.nullable().default(null),
  value: amount.nullable().default(null),
  currency: currencySchema,
  notes: notes.default(""),
});

export const contractCreateSchema = contractFields
  .extend({
    commandId: z.uuid(),
    /** `active` puts it straight into the register; a draft is a contract still being agreed. */
    status: z.enum(["draft", "active"]).default("active"),
  })
  .refine((v) => Boolean(v.customerId || v.supplierId || v.partyName), partyIssue)
  .refine(datesInOrder, datesIssue);

export const contractUpdateSchema = z
  .object({
    ...revision,
    title: text(200).optional(),
    type: z.enum(contractTypes).optional(),
    customerId: z.uuid().nullable().optional(),
    supplierId: z.uuid().nullable().optional(),
    partyName: optionalText(200).optional(),
    ownerId: z.uuid().nullable().optional(),
    startDate: z.iso.date().optional(),
    endDate: z.iso.date().nullable().optional(),
    autoRenew: z.boolean().optional(),
    noticePeriodDays: noticePeriod.nullable().optional(),
    value: amount.nullable().optional(),
    currency: currencySchema.optional(),
    notes: notes.optional(),
    /** Activate a draft. An active term can't go back to draft. */
    status: z.literal("active").optional(),
  })
  .refine((v) => Object.keys(v).length > 1, "Pass at least one field to change")
  .refine(datesInOrder, datesIssue);

export const contractRenewSchema = z
  .object({
    commandId: z.uuid(),
    ...revision,
    /** Default: the day after the current term ends. */
    startDate: z.iso.date().optional(),
    /** Null: the new term is open-ended. */
    endDate: z.iso.date().nullable(),
    /** Default: the current term's value and currency. */
    value: amount.nullable().optional(),
    currency: currencySchema.optional(),
    noticePeriodDays: noticePeriod.nullable().optional(),
    autoRenew: z.boolean().optional(),
    notes: notes.optional(),
  })
  .refine(datesInOrder, datesIssue);

export const contractTerminateSchema = z.object({
  ...revision,
  /** The day the contract ends early (or ended). */
  terminatedOn: z.iso.date(),
  reason: text(2000),
});

export const contractListSchema = z.object({
  /** Derived status: `expiring` and `expired` are active terms near or past their end date. */
  status: z.enum([...contractStatuses, "current", "all"]).default("current"),
  type: z.enum(contractTypes).optional(),
  customerId: z.uuid().optional(),
  supplierId: z.uuid().optional(),
  ownerId: z.uuid().optional(),
  /** Active terms ending within this many days (and not yet ended). */
  expiringWithinDays: z.coerce.number().int().min(0).max(3650).optional(),
  /** Reference, title, party, notes, and the linked customer or supplier name. */
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export type ContractCreateInput = z.infer<typeof contractCreateSchema>;
export type ContractUpdateInput = z.infer<typeof contractUpdateSchema>;
export type ContractRenewInput = z.infer<typeof contractRenewSchema>;
export type ContractTerminateInput = z.infer<typeof contractTerminateSchema>;
export type ContractListQuery = z.infer<typeof contractListSchema>;
