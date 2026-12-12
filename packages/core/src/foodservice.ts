import { z } from "zod";
import { isIsoDateInRange } from "./sops";

const name = z.string().trim().min(1).max(160);
const note = z.string().trim().min(1).max(2000);
export const kitchenDateSchema = z.iso.date().refine(isIsoDateInRange);
const evidence = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.uuid().toLowerCase();
/**
 * The outlet whose diary it is: one kitchen diary per facility per day (docs/plans/multi-site.md).
 * Default: the caller's facility (the primary for all-facilities members).
 */
const facilityId = id.optional();
export const kitchenDayQuerySchema = z.object({ day: kitchenDateSchema.optional(), facilityId });
export const kitchenFacilityQuerySchema = z.object({ facilityId });
export const kitchenChecksSchema = z
  .object({
    facilityId,
    evidence,
    openingId: id.nullable(),
    closingId: id.nullable(),
  })
  .refine((input) => !input.openingId || input.openingId !== input.closingId, {
    message: "Choose distinct opening and closing checks",
  });
export const kitchenProbeSchema = z.object({
  facilityId,
  subject: name,
  celsius: z.number().min(-273.15).max(1000).multipleOf(0.01),
  measuredAt: z.iso.datetime({ offset: true }).optional(),
  note: note.optional(),
});
export const kitchenReviewSchema = z.object({
  facilityId,
  evidence,
  note,
});
export const menuSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("item"), id }),
  z.object({ kind: z.literal("recipe"), id }),
]);
export const menuDraftSchema = z.object({
  facilityIds: z.array(z.uuid()).max(500).optional(),
  name,
  archived: z.boolean().default(false),
  dishes: z
    .array(
      z.object({
        id: id.nullish(),
        name,
        sources: z
          .array(menuSourceSchema)
          .max(20)
          .refine(
            (sources) => new Set(sources.map(({ kind, id }) => `${kind}:${id}`)).size === sources.length,
            "Each source can only be linked once per dish",
          ),
      }),
    )
    .min(1)
    .max(100)
    .refine((dishes) => {
      const ids = dishes.flatMap((dish) => (dish.id ? [dish.id] : []));
      return new Set(ids).size === ids.length;
    }, "Each existing dish can only appear once"),
});
export const menuUpdateSchema = menuDraftSchema.extend({ revision: z.number().int().positive() });
export type MenuSource = z.infer<typeof menuSourceSchema>;
export type MenuDraft = z.infer<typeof menuDraftSchema>;

type KitchenCheckEvidence = {
  id: string;
  templateName: string;
  performedAt: string;
  performedByName: string | null;
  outcome: string;
  note: string | null;
  correctedByCheckId: string | null;
  results: { prompt: string; result: string; note: string | null }[];
};

export type KitchenSnapshot = {
  opening: KitchenCheckEvidence | null;
  closing: KitchenCheckEvidence | null;
  probes: {
    id: string;
    subject: string;
    celsius: number;
    measuredAt: string;
    recordedAt: string;
    recordedByName: string;
    note: string | null;
  }[];
};
