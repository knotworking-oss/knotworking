import { SERVICE_DESK_MAX_FILES } from "./service-desk";
import { z } from "zod";

const id = z.uuid().toLowerCase();
const taskTargets = ["title", "description", "priority", "startDate", "dueDate", "estimateMinutes"] as const;
/** Who is asking. Kept on the service desk ticket, never on the task; needs an enabled queue. */
export const intakeRequesterTargets = ["requesterEmail", "requesterName"] as const;
export const intakeTargetSchema = z.union([z.enum(taskTargets), z.enum(intakeRequesterTargets), id]);
export const intakeFieldSchema = z.strictObject({
  target: intakeTargetSchema,
  label: z.string().trim().min(1).max(100),
  required: z.boolean(),
});

export const intakeFormSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(100),
    teamId: id,
    projectId: id.nullable(),
    triageStateId: id,
    acceptStateId: id,
    visibility: z.enum(["members", "public"]),
    enabled: z.boolean(),
    emailEnabled: z.boolean(),
    fields: z.array(intakeFieldSchema).min(1).max(12),
  })
  .refine(
    ({ fields }) =>
      fields.some((field) => field.target === "title" && field.required) &&
      new Set(fields.map((field) => field.target)).size === fields.length,
    "Map a required title and use each target only once",
  )
  .refine(
    ({ emailEnabled, fields }) =>
      !emailEnabled ||
      !fields.some((field) => field.required && field.target !== "title" && field.target !== "description"),
    "Email can only supply a title and description",
  );
export type IntakeFormInput = z.infer<typeof intakeFormSchema>;

export const intakeSubmitSchema = z.strictObject({
  key: id,
  revision: id,
  answers: z
    .record(
      intakeTargetSchema,
      z.union([z.string().max(10_000), z.number().min(-1e12).max(1e12), z.boolean(), z.array(id).max(100)]),
    )
    .refine((answers) => Object.keys(answers).length <= 12, "Too many answers"),
});
export type IntakeSubmitInput = z.infer<typeof intakeSubmitSchema>;

export const intakePublicSubmitSchema = intakeSubmitSchema.safeExtend({
  challenge: z.string().max(100),
  website: z
    .string()
    .max(100)
    .refine((value) => value === "")
    .optional(),
});

const emailMessageId = z
  .string()
  .trim()
  .min(1)
  .max(998)
  .regex(/^[!-~]+$/);

/** Files decoded by the signed email relay. The API enforces the configured upload budget. */
const intakeEmailAttachment = z.strictObject({
  filename: z.string().min(1).max(1000),
  contentType: z.string().max(200),
  data: z.base64().min(4),
});

export const intakeEmailSchema = z.strictObject({
  attachments: z.array(intakeEmailAttachment).max(SERVICE_DESK_MAX_FILES).optional(),
  messageId: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^[!-~]+$/),
  subject: z.string().max(512),
  text: z.string().max(10_000),
  /** The sender, as the relay verified it. Used only as a service desk requester. */
  from: z
    .strictObject({
      address: z.string().trim().toLowerCase().max(254).pipe(z.email()),
      name: z.string().trim().max(200).optional(),
    })
    .optional(),
  /** The `In-Reply-To` header's message ID, so a service desk reply joins its ticket. */
  inReplyTo: emailMessageId.optional(),
  /** The `References` header's message IDs, oldest first. */
  references: z.array(emailMessageId).max(100).optional(),
  /** The recipient addresses (To and Cc), so a plus-addressed service desk reply joins its ticket. */
  to: z.array(z.string().trim().toLowerCase().max(254).pipe(z.email())).max(50).optional(),
});

export type IntakeEmailInput = z.infer<typeof intakeEmailSchema>;

export const intakeQueueSchema = z.object({
  teamId: id,
  before: id.optional(),
  snoozed: z.enum(["true", "false"]).optional(),
});

export const intakeDecisionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("accept"), stateId: id.optional() }),
  z.strictObject({ action: z.literal("decline") }),
  z.strictObject({ action: z.literal("duplicate"), targetId: id }),
  z.strictObject({ action: z.literal("snooze"), until: z.iso.datetime({ offset: true }) }),
  z.strictObject({ action: z.literal("wake") }),
]);
export type IntakeDecision = z.infer<typeof intakeDecisionSchema>;
