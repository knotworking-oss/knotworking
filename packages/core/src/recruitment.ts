import { z } from "zod";

/**
 * Recruitment module (`recruitment`, depends on People, enhanced by Calendar): openings with their
 * own pipeline of stages, candidates shared across openings, applications that move through the
 * pipeline, interviews with blind structured feedback, offers, and hiring into People.
 *
 * Candidate data is personal data. Openings are visible to every reader; candidates, applications,
 * interviews, feedback and offers only to `manage` members and to `write` members on the
 * opening's hiring team. See docs/recruitment.md. No DOM or Node APIs.
 */

// ─── Openings ────────────────────────────────────────────────────────────────

export const recruitmentOpeningStatuses = ["draft", "open", "on_hold", "filled", "closed"] as const;
export type RecruitmentOpeningStatus = (typeof recruitmentOpeningStatuses)[number];
export const recruitmentOpeningStatusLabels: Record<RecruitmentOpeningStatus, string> = {
  draft: "Draft",
  open: "Open",
  on_hold: "On hold",
  filled: "Filled",
  closed: "Closed",
};
/** Statuses in which applications can be added. */
export const recruitmentOpeningAcceptsApplications = (status: RecruitmentOpeningStatus) =>
  status === "open" || status === "on_hold" || status === "draft";

export const recruitmentEmploymentTypes = [
  "full_time",
  "part_time",
  "fixed_term",
  "temporary",
  "contractor",
  "apprenticeship",
  "internship",
] as const;
export type RecruitmentEmploymentType = (typeof recruitmentEmploymentTypes)[number];
export const recruitmentEmploymentTypeLabels: Record<RecruitmentEmploymentType, string> = {
  full_time: "Full time",
  part_time: "Part time",
  fixed_term: "Fixed term",
  temporary: "Temporary",
  contractor: "Contractor",
  apprenticeship: "Apprenticeship",
  internship: "Internship",
};

// ─── Stages ──────────────────────────────────────────────────────────────────

/** `active` stages hold candidates in progress; the one `hired` stage, last, is reached by hiring. */
export const recruitmentStageKinds = ["active", "hired"] as const;
export type RecruitmentStageKind = (typeof recruitmentStageKinds)[number];

export const RECRUITMENT_MAX_STAGES = 20;

export const recruitmentDefaultStages: readonly { name: string; kind: RecruitmentStageKind }[] = [
  { name: "Applied", kind: "active" },
  { name: "Screening", kind: "active" },
  { name: "Interview", kind: "active" },
  { name: "Offer", kind: "active" },
  { name: "Hired", kind: "hired" },
];

const stageName = z.string().trim().min(1).max(60);

/**
 * Why a list of stages isn't a valid pipeline, or null: 2-20 stages, names unique (ignoring case),
 * and exactly one `hired` stage, which comes last.
 */
export function recruitmentStagesProblem(stages: readonly { name: string; kind: RecruitmentStageKind }[]) {
  if (stages.length < 2) return "A pipeline needs at least two stages";
  if (stages.length > RECRUITMENT_MAX_STAGES)
    return `A pipeline has at most ${RECRUITMENT_MAX_STAGES} stages`;
  const names = new Set(stages.map((s) => s.name.trim().toLowerCase()));
  if (names.size !== stages.length) return "Stage names must be different";
  const hired = stages.filter((s) => s.kind === "hired");
  if (hired.length !== 1 || stages[stages.length - 1]!.kind !== "hired")
    return "A pipeline ends with exactly one hired stage";
  return null;
}

const stageTemplateSchema = z
  .array(z.object({ name: stageName, kind: z.enum(recruitmentStageKinds) }))
  .superRefine((stages, ctx) => {
    const problem = recruitmentStagesProblem(stages);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });

// ─── Settings ────────────────────────────────────────────────────────────────

/** Longest retention a workspace can set before rejected candidates are anonymised (10 years). */
export const RECRUITMENT_MAX_RETENTION_MONTHS = 120;

export const recruitmentSettingsUpdateSchema = z
  .object({
    /** The pipeline new openings copy. Existing openings keep theirs. */
    stageTemplate: stageTemplateSchema,
    /**
     * Anonymise candidates whose applications are all rejected or withdrawn this many months after
     * the last one closed. `null` keeps them.
     */
    rejectedRetentionMonths: z.number().int().min(1).max(RECRUITMENT_MAX_RETENTION_MONTHS).nullable(),
    /** 0 before the settings were first saved. */
    expectedRevision: z.number().int().min(0),
  })
  .partial()
  .refine(
    ({ expectedRevision: _r, ...patch }) => Object.values(patch).some((v) => v !== undefined),
    "Nothing to update",
  );
export type RecruitmentSettingsUpdateInput = z.infer<typeof recruitmentSettingsUpdateSchema>;

// ─── Shared field helpers ────────────────────────────────────────────────────

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => v || null)
    .nullable();
const requiredText = (max: number) => z.string().trim().min(1).max(max);
const isoDate = z.iso.date();
/** An instant with an explicit offset or `Z`. */
const instant = z.iso.datetime({ offset: true });
const revision = z.number().int().min(1);
const pageFields = {
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
};

// ─── Openings ────────────────────────────────────────────────────────────────

const openingFields = {
  title: requiredText(200),
  department: optionalText(200),
  location: optionalText(200),
  employmentType: z.enum(recruitmentEmploymentTypes),
  /** A workspace member. Always on the hiring team. */
  hiringManagerId: z.uuid().nullable(),
  /** Other members on the hiring team (they need `write` to see candidates). */
  hiringTeamIds: z.array(z.uuid()).max(50),
  headcount: z.number().int().min(1).max(1000),
  description: optionalText(20_000),
};

export const recruitmentOpeningCreateSchema = z.object({
  id: z.uuid().optional(),
  title: openingFields.title,
  department: openingFields.department.optional(),
  location: openingFields.location.optional(),
  employmentType: openingFields.employmentType.default("full_time"),
  hiringManagerId: openingFields.hiringManagerId.optional(),
  hiringTeamIds: openingFields.hiringTeamIds.default([]),
  headcount: openingFields.headcount.default(1),
  description: openingFields.description.optional(),
  /** Default `draft`. Only `draft` or `open` when creating. */
  status: z.enum(["draft", "open"]).default("draft"),
});
export type RecruitmentOpeningCreateInput = z.infer<typeof recruitmentOpeningCreateSchema>;

export const recruitmentOpeningUpdateSchema = z
  .object({
    ...openingFields,
    status: z.enum(recruitmentOpeningStatuses),
    expectedRevision: revision,
  })
  .partial()
  .refine(
    ({ expectedRevision: _r, ...patch }) => Object.values(patch).some((v) => v !== undefined),
    "Nothing to update",
  );
export type RecruitmentOpeningUpdateInput = z.infer<typeof recruitmentOpeningUpdateSchema>;

/**
 * An opening's pipeline. Stages with an `id` keep it (renamed or moved); stages without one are
 * new; stages left out are removed, which needs them to hold no applications.
 */
export const recruitmentOpeningStagesSchema = z
  .object({
    stages: z.array(
      z.object({ id: z.uuid().optional(), name: stageName, kind: z.enum(recruitmentStageKinds) }),
    ),
    expectedRevision: revision,
  })
  .superRefine(({ stages }, ctx) => {
    const problem = recruitmentStagesProblem(stages);
    if (problem) ctx.addIssue({ code: "custom", path: ["stages"], message: problem });
    const ids = stages.flatMap((s) => (s.id ? [s.id] : []));
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({ code: "custom", path: ["stages"], message: "A stage appears twice" });
  });
export type RecruitmentOpeningStagesInput = z.infer<typeof recruitmentOpeningStagesSchema>;

export const recruitmentOpeningListQuerySchema = z.object({
  /** Default: everything but closed openings. */
  status: z.enum([...recruitmentOpeningStatuses, "live", "all"]).default("live"),
  /** Title, department or location. */
  q: z.string().trim().max(200).optional(),
  /** Only openings the caller is on the hiring team of. */
  mine: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  ...pageFields,
});
export type RecruitmentOpeningListQuery = z.infer<typeof recruitmentOpeningListQuerySchema>;

// ─── Candidates ──────────────────────────────────────────────────────────────

const candidateFields = {
  firstName: requiredText(100),
  lastName: requiredText(100),
  email: z
    .string()
    .trim()
    .max(320)
    .transform((v) => v.toLowerCase() || null)
    .pipe(z.email().nullable())
    .nullable(),
  phone: optionalText(50),
  /** Where they came from: a job board, a referral, an agency, the careers page. */
  source: optionalText(200),
  notes: optionalText(10_000),
};

export const recruitmentCandidateCreateSchema = z.object({
  id: z.uuid().optional(),
  firstName: candidateFields.firstName,
  lastName: candidateFields.lastName,
  email: candidateFields.email.optional(),
  phone: candidateFields.phone.optional(),
  source: candidateFields.source.optional(),
  notes: candidateFields.notes.optional(),
});
export type RecruitmentCandidateCreateInput = z.infer<typeof recruitmentCandidateCreateSchema>;

export const recruitmentCandidateUpdateSchema = z
  .object({ ...candidateFields, expectedRevision: revision })
  .partial()
  .refine(
    ({ expectedRevision: _r, ...patch }) => Object.values(patch).some((v) => v !== undefined),
    "Nothing to update",
  );
export type RecruitmentCandidateUpdateInput = z.infer<typeof recruitmentCandidateUpdateSchema>;

export const recruitmentCandidateListQuerySchema = z.object({
  /** Name, email, phone or source. */
  q: z.string().trim().max(200).optional(),
  openingId: z.uuid().optional(),
  ...pageFields,
});
export type RecruitmentCandidateListQuery = z.infer<typeof recruitmentCandidateListQuerySchema>;

/** Placeholder name of an anonymised candidate. */
export const RECRUITMENT_ANONYMISED_NAME = { firstName: "Anonymised", lastName: "candidate" } as const;

// ─── Applications ────────────────────────────────────────────────────────────

/**
 * `active` is in the pipeline; `rejected` and `withdrawn` stopped (the card keeps its stage and can
 * be reopened); `hired` is final and linked to a People record.
 */
export const recruitmentApplicationStatuses = ["active", "rejected", "withdrawn", "hired"] as const;
export type RecruitmentApplicationStatus = (typeof recruitmentApplicationStatuses)[number];
export const recruitmentApplicationStatusLabels: Record<RecruitmentApplicationStatus, string> = {
  active: "In progress",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
  hired: "Hired",
};

export const recruitmentRejectionReasons = [
  "not_qualified",
  "experience",
  "better_candidate",
  "salary",
  "location",
  "availability",
  "no_show",
  "failed_checks",
  "position_filled",
  "other",
] as const;
export type RecruitmentRejectionReason = (typeof recruitmentRejectionReasons)[number];
export const recruitmentRejectionReasonLabels: Record<RecruitmentRejectionReason, string> = {
  not_qualified: "Doesn't meet the requirements",
  experience: "Not enough experience",
  better_candidate: "A better-matched candidate",
  salary: "Salary expectations",
  location: "Location",
  availability: "Availability or start date",
  no_show: "Didn't attend",
  failed_checks: "Failed pre-employment checks",
  position_filled: "Position filled",
  other: "Other",
};

export const recruitmentApplicationCreateSchema = z
  .object({
    id: z.uuid().optional(),
    openingId: z.uuid(),
    /** An existing candidate, or `candidate` to add one. */
    candidateId: z.uuid().optional(),
    candidate: recruitmentCandidateCreateSchema.optional(),
    /** Default: the pipeline's first stage. */
    stageId: z.uuid().optional(),
    note: optionalText(2000).optional(),
  })
  .refine((v) => (v.candidateId ? !v.candidate : !!v.candidate), {
    message: "Give either candidateId or candidate",
    path: ["candidateId"],
  });
export type RecruitmentApplicationCreateInput = z.infer<typeof recruitmentApplicationCreateSchema>;

export const recruitmentApplicationMoveSchema = z.object({
  stageId: z.uuid(),
  note: optionalText(2000).optional(),
  expectedRevision: revision,
});
export type RecruitmentApplicationMoveInput = z.infer<typeof recruitmentApplicationMoveSchema>;

export const recruitmentApplicationRejectSchema = z.object({
  reason: z.enum(recruitmentRejectionReasons),
  note: optionalText(2000).optional(),
  expectedRevision: revision,
});
export type RecruitmentApplicationRejectInput = z.infer<typeof recruitmentApplicationRejectSchema>;

/** Withdrawing (the candidate stepped back) or reopening a stopped application. */
export const recruitmentApplicationStateSchema = z.object({
  note: optionalText(2000).optional(),
  expectedRevision: revision,
});
export type RecruitmentApplicationStateInput = z.infer<typeof recruitmentApplicationStateSchema>;

export const recruitmentHireSchema = z.object({
  expectedRevision: revision,
  /** Default: the next free staff number. */
  staffNumber: z
    .string()
    .regex(/^\d{6}$/)
    .optional(),
  /** Default: the accepted offer's start date. */
  startDate: isoDate.optional(),
});
export type RecruitmentHireInput = z.infer<typeof recruitmentHireSchema>;

export const recruitmentApplicationListQuerySchema = z.object({
  openingId: z.uuid().optional(),
  candidateId: z.uuid().optional(),
  stageId: z.uuid().optional(),
  /** Default: every status. */
  status: z.enum([...recruitmentApplicationStatuses, "all"]).default("all"),
  ...pageFields,
});
export type RecruitmentApplicationListQuery = z.infer<typeof recruitmentApplicationListQuerySchema>;

export const recruitmentEventKinds = [
  "created",
  "moved",
  "rejected",
  "withdrawn",
  "reopened",
  "interview_scheduled",
  "interview_changed",
  "offer_created",
  "offer_changed",
  "hired",
] as const;
export type RecruitmentEventKind = (typeof recruitmentEventKinds)[number];

// ─── Interviews and feedback ─────────────────────────────────────────────────

export const recruitmentInterviewStatuses = ["scheduled", "completed", "cancelled"] as const;
export type RecruitmentInterviewStatus = (typeof recruitmentInterviewStatuses)[number];
export const recruitmentInterviewStatusLabels: Record<RecruitmentInterviewStatus, string> = {
  scheduled: "Scheduled",
  completed: "Completed",
  cancelled: "Cancelled",
};

/** Longest interview: 12 hours. */
export const RECRUITMENT_MAX_INTERVIEW_MINUTES = 12 * 60;
export const RECRUITMENT_MAX_INTERVIEWERS = 10;

const interviewTimesInOrder = (v: { startsAt?: string; endsAt?: string }) =>
  !v.startsAt ||
  !v.endsAt ||
  (Date.parse(v.endsAt) > Date.parse(v.startsAt) &&
    Date.parse(v.endsAt) - Date.parse(v.startsAt) <= RECRUITMENT_MAX_INTERVIEW_MINUTES * 60_000);
const INTERVIEW_TIMES_MESSAGE = "An interview ends after it starts, within 12 hours";

const interviewFields = {
  /** Default: the stage's name, e.g. "Interview". Never the candidate's name. */
  title: requiredText(200),
  startsAt: instant,
  endsAt: instant,
  location: optionalText(500),
  interviewerIds: z.array(z.uuid()).min(1).max(RECRUITMENT_MAX_INTERVIEWERS),
  /** A workspace meeting (needs the calendar module). */
  meetingId: z.uuid().nullable(),
};

export const recruitmentInterviewCreateSchema = z
  .object({
    id: z.uuid().optional(),
    title: interviewFields.title.optional(),
    startsAt: interviewFields.startsAt,
    endsAt: interviewFields.endsAt,
    location: interviewFields.location.optional(),
    interviewerIds: interviewFields.interviewerIds,
    meetingId: interviewFields.meetingId.optional(),
  })
  .refine(interviewTimesInOrder, { message: INTERVIEW_TIMES_MESSAGE, path: ["endsAt"] });
export type RecruitmentInterviewCreateInput = z.infer<typeof recruitmentInterviewCreateSchema>;

export const recruitmentInterviewUpdateSchema = z
  .object({
    ...interviewFields,
    status: z.enum(recruitmentInterviewStatuses),
    expectedRevision: revision,
  })
  .partial()
  .refine(
    ({ expectedRevision: _r, ...patch }) => Object.values(patch).some((v) => v !== undefined),
    "Nothing to update",
  )
  .refine(interviewTimesInOrder, { message: INTERVIEW_TIMES_MESSAGE, path: ["endsAt"] });
export type RecruitmentInterviewUpdateInput = z.infer<typeof recruitmentInterviewUpdateSchema>;

export const recruitmentInterviewListQuerySchema = z.object({
  /** Default: only interviews the caller is an interviewer on. */
  mine: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .default(true),
  /** Only interviews whose feedback from the caller is still due. */
  feedbackDue: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  applicationId: z.uuid().optional(),
  from: instant.optional(),
  to: instant.optional(),
  ...pageFields,
});
export type RecruitmentInterviewListQuery = z.infer<typeof recruitmentInterviewListQuerySchema>;

export const recruitmentRecommendations = ["strong_no", "no", "yes", "strong_yes"] as const;
export type RecruitmentRecommendation = (typeof recruitmentRecommendations)[number];
export const recruitmentRecommendationLabels: Record<RecruitmentRecommendation, string> = {
  strong_no: "Strong no",
  no: "No",
  yes: "Yes",
  strong_yes: "Strong yes",
};
export const RECRUITMENT_RATING_MAX = 5;

/** One interviewer's feedback. Submitted once: it is final. */
export const recruitmentFeedbackSchema = z.object({
  rating: z.number().int().min(1).max(RECRUITMENT_RATING_MAX),
  recommendation: z.enum(recruitmentRecommendations),
  notes: optionalText(10_000).optional(),
});
export type RecruitmentFeedbackInput = z.infer<typeof recruitmentFeedbackSchema>;

/**
 * Whether a viewer may see the other interviewers' feedback on an interview: anyone with access
 * who isn't one of its interviewers, or an interviewer once they have submitted their own.
 */
export function recruitmentFeedbackVisible(
  viewerId: string,
  feedback: readonly { interviewerId: string; submittedAt: string | Date | null }[],
) {
  const own = feedback.find((f) => f.interviewerId === viewerId);
  return !own || own.submittedAt != null;
}

// ─── Offers ──────────────────────────────────────────────────────────────────

export const recruitmentOfferStatuses = ["draft", "made", "accepted", "declined", "withdrawn"] as const;
export type RecruitmentOfferStatus = (typeof recruitmentOfferStatuses)[number];
export const recruitmentOfferStatusLabels: Record<RecruitmentOfferStatus, string> = {
  draft: "Draft",
  made: "Made",
  accepted: "Accepted",
  declined: "Declined",
  withdrawn: "Withdrawn",
};
/** Offers that still count: an application has at most one at a time. */
export const recruitmentOfferIsLive = (status: RecruitmentOfferStatus) =>
  status === "draft" || status === "made" || status === "accepted";
/** Allowed offer status changes. Accepted, declined and withdrawn are final, except accepted → withdrawn. */
export const recruitmentOfferTransitions: Record<RecruitmentOfferStatus, readonly RecruitmentOfferStatus[]> =
  {
    draft: ["made", "withdrawn"],
    made: ["accepted", "declined", "withdrawn"],
    accepted: ["withdrawn"],
    declined: [],
    withdrawn: [],
  };

export const recruitmentSalaryPeriods = ["year", "month", "week", "hour"] as const;
export type RecruitmentSalaryPeriod = (typeof recruitmentSalaryPeriods)[number];
export const recruitmentSalaryPeriodLabels: Record<RecruitmentSalaryPeriod, string> = {
  year: "per year",
  month: "per month",
  week: "per week",
  hour: "per hour",
};

/** A money amount as a decimal string (numeric in the database), at most two places. */
const salary = z
  .union([z.number(), z.string().trim()])
  .transform((v) => String(v))
  .pipe(
    z.string().regex(/^\d{1,10}(\.\d{1,2})?$/, "A salary is a positive amount with at most two decimals"),
  );

const offerFields = {
  salary,
  salaryPeriod: z.enum(recruitmentSalaryPeriods),
  startDate: isoDate.nullable(),
  notes: optionalText(4000),
};

export const recruitmentOfferCreateSchema = z.object({
  id: z.uuid().optional(),
  salary: offerFields.salary,
  salaryPeriod: offerFields.salaryPeriod.default("year"),
  startDate: offerFields.startDate.optional(),
  notes: offerFields.notes.optional(),
  /** Default `draft`. */
  status: z.enum(["draft", "made"]).default("draft"),
});
export type RecruitmentOfferCreateInput = z.infer<typeof recruitmentOfferCreateSchema>;

export const recruitmentOfferUpdateSchema = z
  .object({ ...offerFields, status: z.enum(recruitmentOfferStatuses), expectedRevision: revision })
  .partial()
  .refine(
    ({ expectedRevision: _r, ...patch }) => Object.values(patch).some((v) => v !== undefined),
    "Nothing to update",
  );
export type RecruitmentOfferUpdateInput = z.infer<typeof recruitmentOfferUpdateSchema>;

// ─── Access ──────────────────────────────────────────────────────────────────

/**
 * The hiring team of an opening: its hiring manager and named team members. Only those with
 * `write` (and `manage` members, team or not) see the opening's candidates.
 */
export function recruitmentHiringTeam(opening: {
  hiringManagerId: string | null;
  hiringTeamIds: readonly string[];
}): string[] {
  return [
    ...new Set([...(opening.hiringManagerId ? [opening.hiringManagerId] : []), ...opening.hiringTeamIds]),
  ];
}

/** Whether a viewer may see an opening's candidates. */
export function recruitmentCanSeeCandidates(
  viewer: { id: string; canWrite: boolean; canManage: boolean },
  opening: { hiringManagerId: string | null; hiringTeamIds: readonly string[] },
) {
  return viewer.canManage || (viewer.canWrite && recruitmentHiringTeam(opening).includes(viewer.id));
}
