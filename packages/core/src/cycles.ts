import { z } from "zod";

export const cycleEstimateScales = ["minutes", "fibonacci", "linear", "tshirt"] as const;
export type CycleEstimateScale = (typeof cycleEstimateScales)[number];
export const cyclePointOptions = {
  fibonacci: [1, 2, 3, 5, 8, 13, 21],
  linear: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  tshirt: [1, 2, 3, 4, 5],
} as const;
export const cycleShirtSizes = ["XS", "S", "M", "L", "XL"];

export const cycleSettingsSchema = z.strictObject({
  cadenceDays: z.number().int().min(7).max(42),
  estimateScale: z.enum(cycleEstimateScales),
});

export const cycleTaskPatchSchema = z
  .strictObject({
    cycleId: z.uuid().toLowerCase().nullable().optional(),
    expectedCycleId: z.uuid().toLowerCase().nullable().optional(),
    estimatePoints: z.number().int().min(1).max(21).nullable().optional(),
  })
  .refine((input) => input.cycleId === undefined || input.expectedCycleId !== undefined, {
    message: "Include the task's current cycle when changing membership",
  });

export function cycleState(cycle: { startsOn: string; endsOn: string }, today: string) {
  if (today < cycle.startsOn) return "upcoming" as const;
  return today < cycle.endsOn ? ("active" as const) : ("closed" as const);
}

export function cycleDuration(cycle: { startsOn: string; endsOn: string }) {
  return (Date.parse(cycle.endsOn) - Date.parse(cycle.startsOn)) / 86_400_000;
}

export function cycleVelocityKey(cycle: {
  startsOn: string;
  endsOn: string;
  estimateScale: CycleEstimateScale;
}) {
  return `${cycle.estimateScale}:${cycleDuration(cycle)}`;
}
