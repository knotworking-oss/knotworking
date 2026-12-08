/**
 * Recruitment module (`recruitment`): openings, their pipeline stages, candidates, applications
 * and their history, interviews with per-interviewer feedback, and offers. See docs/recruitment.md
 * and `@knotworking/core` recruitment.ts.
 *
 * Candidate data is personal data: the server shows it only to `manage` members and to `write`
 * members on the opening's hiring team. Access always joins through the opening (the future
 * facility anchor, see docs/plans/multi-site.md). Nothing here is deleted: applications are
 * rejected or withdrawn, and candidates past the retention period are anonymised in place.
 */
import type {
  RecruitmentApplicationStatus,
  RecruitmentEmploymentType,
  RecruitmentEventKind,
  RecruitmentInterviewStatus,
  RecruitmentOfferStatus,
  RecruitmentOpeningStatus,
  RecruitmentRecommendation,
  RecruitmentRejectionReason,
  RecruitmentSalaryPeriod,
  RecruitmentStageKind,
} from "@knotworking/core";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "../schema";
import { meetings } from "./calendar";
import { pk, timestamps, ts, workspaceRef } from "./helpers";
import { staff } from "./people";

const userRef = (name: string) => uuid(name).references(() => users.id, { onDelete: "set null" });

/** One row per workspace: the default pipeline new openings copy, and the retention period. */
export const recruitmentSettings = pgTable(
  "recruitment_settings",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    stageTemplate: jsonb("stage_template").$type<{ name: string; kind: RecruitmentStageKind }[]>().notNull(),
    /** Months after the last rejection before a candidate is anonymised; null keeps them. */
    rejectedRetentionMonths: integer("rejected_retention_months"),
    revision: integer("revision").notNull().default(1),
    ...timestamps(),
  },
  (t) => [uniqueIndex("recruitment_settings_workspace_key").on(t.workspaceId)],
);

export const recruitmentOpenings = pgTable(
  "recruitment_openings",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    title: text("title").notNull(),
    department: text("department"),
    location: text("location"),
    employmentType: text("employment_type").$type<RecruitmentEmploymentType>().notNull(),
    hiringManagerId: userRef("hiring_manager_id"),
    /** Other members of the hiring team (the hiring manager is always on it). */
    hiringTeamIds: uuid("hiring_team_ids")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    headcount: integer("headcount").notNull().default(1),
    status: text("status").$type<RecruitmentOpeningStatus>().notNull().default("draft"),
    description: text("description"),
    openedAt: ts("opened_at"),
    closedAt: ts("closed_at"),
    revision: integer("revision").notNull().default(1),
    createdBy: userRef("created_by"),
    ...timestamps(),
  },
  (t) => [
    index("recruitment_openings_workspace_idx").on(t.workspaceId, t.status, t.title),
    check("recruitment_openings_headcount_check", sql`${t.headcount} > 0`),
  ],
);

export const recruitmentOpeningStages = pgTable(
  "recruitment_opening_stages",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    openingId: uuid("opening_id")
      .notNull()
      .references(() => recruitmentOpenings.id),
    name: text("name").notNull(),
    kind: text("kind").$type<RecruitmentStageKind>().notNull().default("active"),
    position: integer("position").notNull(),
    ...timestamps(),
  },
  (t) => [index("recruitment_opening_stages_opening_idx").on(t.openingId, t.position)],
);

export const recruitmentCandidates = pgTable(
  "recruitment_candidates",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    firstName: text("first_name").notNull(),
    lastName: text("last_name").notNull(),
    email: text("email"),
    phone: text("phone"),
    source: text("source"),
    notes: text("notes"),
    /** Set when the personal data was erased (retention or a manager's request). */
    anonymisedAt: ts("anonymised_at"),
    revision: integer("revision").notNull().default(1),
    createdBy: userRef("created_by"),
    ...timestamps(),
  },
  (t) => [
    index("recruitment_candidates_workspace_name_idx").on(t.workspaceId, t.lastName, t.firstName),
    index("recruitment_candidates_workspace_email_idx").on(t.workspaceId, t.email),
  ],
);

export const recruitmentApplications = pgTable(
  "recruitment_applications",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    openingId: uuid("opening_id")
      .notNull()
      .references(() => recruitmentOpenings.id),
    candidateId: uuid("candidate_id")
      .notNull()
      .references(() => recruitmentCandidates.id),
    stageId: uuid("stage_id")
      .notNull()
      .references(() => recruitmentOpeningStages.id),
    status: text("status").$type<RecruitmentApplicationStatus>().notNull().default("active"),
    rejectionReason: text("rejection_reason").$type<RecruitmentRejectionReason>(),
    /** When it was last rejected, withdrawn or hired (the retention clock starts here). */
    closedAt: ts("closed_at"),
    /** The People record the hire created. */
    staffId: uuid("staff_id").references(() => staff.id, { onDelete: "set null" }),
    revision: integer("revision").notNull().default(1),
    createdBy: userRef("created_by"),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex("recruitment_applications_pair_key")
      .on(t.openingId, t.candidateId)
      .where(sql`${t.deletedAt} is null`),
    index("recruitment_applications_opening_idx").on(t.openingId, t.stageId, t.status),
    index("recruitment_applications_candidate_idx").on(t.candidateId),
    index("recruitment_applications_workspace_idx").on(t.workspaceId, t.status, t.closedAt),
  ],
);

/** The stage history of an application: append-only. */
export const recruitmentApplicationEvents = pgTable(
  "recruitment_application_events",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => recruitmentApplications.id),
    kind: text("kind").$type<RecruitmentEventKind>().notNull(),
    fromStageId: uuid("from_stage_id").references(() => recruitmentOpeningStages.id),
    toStageId: uuid("to_stage_id").references(() => recruitmentOpeningStages.id),
    /** The stage names when it happened (stages can be renamed or removed later). */
    fromStageName: text("from_stage_name"),
    toStageName: text("to_stage_name"),
    rejectionReason: text("rejection_reason").$type<RecruitmentRejectionReason>(),
    note: text("note"),
    actorId: userRef("actor_id"),
    at: ts("at").notNull().defaultNow(),
  },
  (t) => [index("recruitment_application_events_application_idx").on(t.applicationId, t.at)],
);

export const recruitmentInterviews = pgTable(
  "recruitment_interviews",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => recruitmentApplications.id),
    /** The application's opening, for access checks without a join. */
    openingId: uuid("opening_id")
      .notNull()
      .references(() => recruitmentOpenings.id),
    title: text("title").notNull(),
    startsAt: ts("starts_at").notNull(),
    endsAt: ts("ends_at").notNull(),
    location: text("location"),
    /** The workspace meeting (calendar module). */
    meetingId: uuid("meeting_id").references(() => meetings.id, { onDelete: "set null" }),
    status: text("status").$type<RecruitmentInterviewStatus>().notNull().default("scheduled"),
    revision: integer("revision").notNull().default(1),
    createdBy: userRef("created_by"),
    ...timestamps(),
  },
  (t) => [
    index("recruitment_interviews_application_idx").on(t.applicationId, t.startsAt),
    index("recruitment_interviews_workspace_idx").on(t.workspaceId, t.status, t.endsAt),
    check("recruitment_interviews_time_check", sql`${t.endsAt} > ${t.startsAt}`),
  ],
);

/** One row per interviewer of an interview; filled in once when they submit. */
export const recruitmentInterviewFeedback = pgTable(
  "recruitment_interview_feedback",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    interviewId: uuid("interview_id")
      .notNull()
      .references(() => recruitmentInterviews.id),
    interviewerId: uuid("interviewer_id")
      .notNull()
      .references(() => users.id),
    rating: smallint("rating"),
    recommendation: text("recommendation").$type<RecruitmentRecommendation>(),
    notes: text("notes"),
    submittedAt: ts("submitted_at"),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex("recruitment_interview_feedback_key")
      .on(t.interviewId, t.interviewerId)
      .where(sql`${t.deletedAt} is null`),
    index("recruitment_interview_feedback_interviewer_idx").on(t.interviewerId, t.submittedAt),
    check(
      "recruitment_interview_feedback_rating_check",
      sql`${t.rating} is null or ${t.rating} between 1 and 5`,
    ),
  ],
);

export const recruitmentOffers = pgTable(
  "recruitment_offers",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => recruitmentApplications.id),
    salary: numeric("salary", { precision: 14, scale: 2 }).notNull(),
    salaryPeriod: text("salary_period").$type<RecruitmentSalaryPeriod>().notNull(),
    startDate: date("start_date"),
    notes: text("notes"),
    status: text("status").$type<RecruitmentOfferStatus>().notNull().default("draft"),
    decidedAt: ts("decided_at"),
    revision: integer("revision").notNull().default(1),
    createdBy: userRef("created_by"),
    ...timestamps(),
  },
  (t) => [
    index("recruitment_offers_application_idx").on(t.applicationId),
    // One live offer (draft, made or accepted) per application.
    uniqueIndex("recruitment_offers_live_key")
      .on(t.applicationId)
      .where(sql`${t.deletedAt} is null and ${t.status} in ('draft', 'made', 'accepted')`),
    check("recruitment_offers_salary_check", sql`${t.salary} >= 0`),
  ],
);
