import { z } from "zod";

const id = z.uuid().toLowerCase();
const label = z.string().trim().min(1).max(80);
const notes = z.string().trim().max(10_000);

export const riskStatuses = ["open", "treating", "accepted", "closed"] as const;
export const riskControlTypes = ["preventive", "detective", "corrective"] as const;
export const riskControlEffectiveness = [
  "unassessed",
  "ineffective",
  "partly_effective",
  "effective",
] as const;
export const riskReferenceKinds = ["objective", "hse_record"] as const;
export const riskActivityKinds = [
  "created",
  "updated",
  "control_added",
  "control_updated",
  "control_removed",
  "action_added",
  "action_updated",
  "action_removed",
  "task_created",
  "reference_added",
  "reference_removed",
  "review_recorded",
] as const;

const axis = z.tuple([label, label, label, label, label]);
const riskBandSchema = z.strictObject({
  label,
  maxScore: z.number().int().min(1).max(25),
  colour: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a six-digit hex colour"),
});
export const riskMatrixSchema = z
  .strictObject({
    likelihood: axis,
    impact: axis,
    bands: z.array(riskBandSchema).min(1).max(10),
  })
  .check((ctx) => {
    const { bands } = ctx.value;
    if (
      bands.at(-1)?.maxScore !== 25 ||
      bands.some((band, i) => i > 0 && band.maxScore <= bands[i - 1]!.maxScore)
    ) {
      ctx.issues.push({
        code: "custom",
        input: bands,
        path: ["bands"],
        message: "Band limits must increase and end at 25",
      });
    }
  });

export type RiskMatrix = z.infer<typeof riskMatrixSchema>;
export const defaultRiskMatrix: RiskMatrix = {
  likelihood: ["Rare", "Unlikely", "Possible", "Likely", "Almost certain"],
  impact: ["Negligible", "Minor", "Moderate", "Major", "Severe"],
  bands: [
    { label: "Low", maxScore: 4, colour: "#a7f3d0" },
    { label: "Moderate", maxScore: 9, colour: "#fde68a" },
    { label: "High", maxScore: 15, colour: "#fdba74" },
    { label: "Critical", maxScore: 25, colour: "#fca5a5" },
  ],
};

const ratingLevel = z.number().int().min(1).max(5);
export const riskRatingSchema = z.strictObject({ likelihood: ratingLevel, impact: ratingLevel });
export type RiskRating = z.infer<typeof riskRatingSchema>;

export function assessRisk(matrix: RiskMatrix, rating: RiskRating) {
  const score = rating.likelihood * rating.impact;
  const band = matrix.bands.find((band) => score <= band.maxScore)!;
  return {
    ...rating,
    likelihoodLabel: matrix.likelihood[rating.likelihood - 1]!,
    impactLabel: matrix.impact[rating.impact - 1]!,
    score,
    band,
  };
}

export type RiskAssessment = ReturnType<typeof assessRisk>;
export type RiskScoreSnapshot = { inherent: RiskAssessment; residual: RiskAssessment };

export const riskWriteSchema = z.strictObject({
  title: z.string().trim().min(1).max(300),
  category: label,
  ownerId: id,
  description: notes,
  cause: notes,
  consequence: notes,
  inherent: riskRatingSchema,
  residual: riskRatingSchema,
  reviewEveryDays: z.number().int().min(1).max(3650),
  nextReviewOn: z.iso.date().optional(),
  status: z.enum(riskStatuses),
});
export const riskUpdateSchema = riskWriteSchema.partial().extend({ revision: id });
export const riskControlSchema = z.strictObject({
  description: notes.min(1),
  ownerId: id,
  type: z.enum(riskControlTypes),
  effectiveness: z.enum(riskControlEffectiveness),
});
export const riskActionSchema = z.strictObject({
  description: notes.min(1),
  completed: z.boolean(),
  taskId: id.nullable().optional(),
});
export const riskCreateTaskSchema = z.strictObject({
  teamId: id,
  title: z.string().trim().min(1).max(300),
  assigneeId: id.optional(),
  dueDate: z.iso.date().optional(),
});
export const riskReviewSchema = z.strictObject({
  revision: id,
  matrixRevision: id.nullable(),
  notes: notes.min(1),
  inherent: riskRatingSchema,
  residual: riskRatingSchema,
});
export const riskReferenceSchema = z.strictObject({ kind: z.enum(riskReferenceKinds), targetId: id });
export const riskMatrixUpdateSchema = z.strictObject({ revision: id.nullable(), matrix: riskMatrixSchema });

export const riskPageSchema = z.object({
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export const riskListSchema = riskPageSchema.extend({
  q: z.string().trim().max(200).optional(),
  category: label.optional(),
  ownerId: id.optional(),
  status: z.enum(riskStatuses).optional(),
  review: z.enum(["due", "overdue"]).optional(),
  likelihood: z.coerce.number().int().min(1).max(5).optional(),
  impact: z.coerce.number().int().min(1).max(5).optional(),
});
