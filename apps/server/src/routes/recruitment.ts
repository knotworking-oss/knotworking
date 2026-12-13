import {
  recruitmentApplicationCreateSchema,
  recruitmentApplicationListQuerySchema,
  recruitmentApplicationMoveSchema,
  recruitmentApplicationRejectSchema,
  recruitmentApplicationStateSchema,
  recruitmentCandidateCreateSchema,
  recruitmentCandidateListQuerySchema,
  recruitmentCandidateUpdateSchema,
  recruitmentFeedbackSchema,
  recruitmentHireSchema,
  recruitmentInterviewCreateSchema,
  recruitmentInterviewListQuerySchema,
  recruitmentInterviewUpdateSchema,
  recruitmentOfferCreateSchema,
  recruitmentOfferUpdateSchema,
  recruitmentOpeningCreateSchema,
  recruitmentOpeningListQuerySchema,
  recruitmentOpeningStagesSchema,
  recruitmentOpeningUpdateSchema,
  recruitmentSettingsUpdateSchema,
} from "@knotworking/core";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { WorkspaceEnv } from "../env";
import { forbidTokens } from "../middleware/auth";
import { assertModule, hideUnreadableLinks, requireModuleLevel } from "../middleware/modules";
import { personOrToken } from "../middleware/token-actions";
import { tryAttachmentDeletions, attachmentDeletionStatus } from "../services/attachment-deletions";
import { emailNotifier } from "../services/notifications";
import {
  anonymiseCandidate,
  createApplication,
  createCandidate,
  createInterview,
  createOffer,
  createOpening,
  getApplication,
  getCandidate,
  getOpening,
  getOpeningBoard,
  getRecruitmentSettings,
  hireApplication,
  listApplications,
  listCandidates,
  listInterviews,
  listOpenings,
  moveApplication,
  recruitmentViewer,
  rejectApplication,
  reopenApplication,
  setOpeningStages,
  submitFeedback,
  updateCandidate,
  updateInterview,
  updateOffer,
  updateOpening,
  updateRecruitmentSettings,
  withdrawApplication,
} from "../services/recruitment";
import { validate } from "../validate";

const idParam = z.object({ id: z.uuid().toLowerCase() });
const write = requireModuleLevel("recruitment", "write");
const manage = requireModuleLevel("recruitment", "manage");
const manageOpenings = personOrToken("recruitment.manage_openings");
const hire = personOrToken("recruitment.hire");
/** Linked records of soft dependencies: an interview's meeting (calendar). */
const links = { meeting: "calendar" } as const;

const viewerOf = (c: Context<WorkspaceEnv>) =>
  recruitmentViewer(c.var.user.id, c.var.workspace.modules.recruitment);
/** Linking a meeting needs the calendar module active and readable. */
const assertLinks = (c: Context<WorkspaceEnv>, input: { meetingId?: string | null }) => {
  if (input.meetingId) assertModule(c, "calendar", "read");
};
/** Interviews inside an application: their meeting link is hidden from those who can't read Calendar. */
const hideMeetings = <T extends { interviews: unknown[] }>(c: Context<WorkspaceEnv>, app: T): T => ({
  ...app,
  interviews: app.interviews.map((i) => hideUnreadableLinks(c, i, links)),
});

/**
 * Recruitment (`recruitment`). Openings are readable with `read`; candidates, applications,
 * interviews and offers need `write` and the opening's hiring team, or `manage` (the services
 * enforce the record rules and answer 404 outside them). Settings, openings, offers, hiring and
 * anonymising are `manage`. See services/recruitment.ts.
 */
export const recruitmentRoutes = new Hono<WorkspaceEnv>()
  // ── Settings ──
  .get("/recruitment/settings", async (c) =>
    c.json(await getRecruitmentSettings(c.var.db, c.var.workspace.id)),
  )
  .put(
    "/recruitment/settings",
    forbidTokens,
    manage,
    validate("json", recruitmentSettingsUpdateSchema),
    async (c) =>
      c.json(
        await updateRecruitmentSettings(c.var.db, c.var.workspace.id, c.var.user.id, c.req.valid("json")),
      ),
  )
  // ── Openings ──
  .get("/recruitment/openings", validate("query", recruitmentOpeningListQuerySchema), async (c) =>
    c.json(await listOpenings(c.var.db, c.var.workspace.id, viewerOf(c), c.req.valid("query"))),
  )
  .post(
    "/recruitment/openings",
    manageOpenings,
    manage,
    validate("json", recruitmentOpeningCreateSchema),
    async (c) =>
      c.json(await createOpening(c.var.db, c.var.workspace.id, viewerOf(c), c.req.valid("json")), 201),
  )
  .get("/recruitment/openings/:id", validate("param", idParam), async (c) =>
    c.json(await getOpening(c.var.db, c.var.workspace.id, viewerOf(c), c.req.valid("param").id)),
  )
  .patch(
    "/recruitment/openings/:id",
    manageOpenings,
    manage,
    validate("param", idParam),
    validate("json", recruitmentOpeningUpdateSchema),
    async (c) =>
      c.json(
        await updateOpening(
          c.var.db,
          c.var.workspace.id,
          viewerOf(c),
          c.req.valid("param").id,
          c.req.valid("json"),
        ),
      ),
  )
  .put(
    "/recruitment/openings/:id/stages",
    manageOpenings,
    manage,
    validate("param", idParam),
    validate("json", recruitmentOpeningStagesSchema),
    async (c) =>
      c.json(
        await setOpeningStages(
          c.var.db,
          c.var.workspace.id,
          viewerOf(c),
          c.req.valid("param").id,
          c.req.valid("json"),
        ),
      ),
  )
  .get("/recruitment/openings/:id/board", validate("param", idParam), async (c) =>
    c.json(await getOpeningBoard(c.var.db, c.var.workspace.id, viewerOf(c), c.req.valid("param").id)),
  )
  // ── Candidates ──
  .get("/recruitment/candidates", validate("query", recruitmentCandidateListQuerySchema), async (c) =>
    c.json(await listCandidates(c.var.db, c.var.workspace.id, viewerOf(c), c.req.valid("query"))),
  )
  .post("/recruitment/candidates", manage, validate("json", recruitmentCandidateCreateSchema), async (c) =>
    c.json(await createCandidate(c.var.db, c.var.workspace.id, viewerOf(c), c.req.valid("json")), 201),
  )
  .get("/recruitment/candidates/:id", validate("param", idParam), async (c) =>
    c.json(await getCandidate(c.var.db, c.var.workspace.id, viewerOf(c), c.req.valid("param").id)),
  )
  .patch(
    "/recruitment/candidates/:id",
    write,
    validate("param", idParam),
    validate("json", recruitmentCandidateUpdateSchema),
    async (c) =>
      c.json(
        await updateCandidate(
          c.var.db,
          c.var.workspace.id,
          viewerOf(c),
          c.req.valid("param").id,
          c.req.valid("json"),
        ),
      ),
  )
  .post(
    "/recruitment/candidates/:id/anonymise",
    forbidTokens,
    manage,
    validate("param", idParam),
    async (c) => {
      const candidate = await anonymiseCandidate(
        c.var.db,
        c.var.workspace.id,
        viewerOf(c),
        c.req.valid("param").id,
      );
      const workspaceId = c.var.workspace.id;
      await tryAttachmentDeletions(c.var.db, c.var.storage, { workspaceId, candidateIds: [candidate.id] });
      const status = await attachmentDeletionStatus(c.var.db, workspaceId, candidate.id);
      return c.json({ ...candidate, fileCleanup: status.pending ? "pending" : "complete" });
    },
  )
  // ── Applications ──
  .get("/recruitment/applications", validate("query", recruitmentApplicationListQuerySchema), async (c) =>
    c.json(await listApplications(c.var.db, c.var.workspace.id, viewerOf(c), c.req.valid("query"))),
  )
  .post("/recruitment/applications", write, validate("json", recruitmentApplicationCreateSchema), async (c) =>
    c.json(
      hideMeetings(
        c,
        await createApplication(
          c.var.db,
          c.var.workspace.id,
          viewerOf(c),
          c.var.activeModules,
          c.req.valid("json"),
          emailNotifier(c.var),
        ),
      ),
      201,
    ),
  )
  .get("/recruitment/applications/:id", validate("param", idParam), async (c) =>
    c.json(
      hideMeetings(
        c,
        await getApplication(c.var.db, c.var.workspace.id, viewerOf(c), c.req.valid("param").id),
      ),
    ),
  )
  .post(
    "/recruitment/applications/:id/move",
    write,
    validate("param", idParam),
    validate("json", recruitmentApplicationMoveSchema),
    async (c) =>
      c.json(
        hideMeetings(
          c,
          await moveApplication(
            c.var.db,
            c.var.workspace.id,
            viewerOf(c),
            c.req.valid("param").id,
            c.req.valid("json"),
          ),
        ),
      ),
  )
  .post(
    "/recruitment/applications/:id/reject",
    write,
    validate("param", idParam),
    validate("json", recruitmentApplicationRejectSchema),
    async (c) =>
      c.json(
        hideMeetings(
          c,
          await rejectApplication(
            c.var.db,
            c.var.workspace.id,
            viewerOf(c),
            c.req.valid("param").id,
            c.req.valid("json"),
          ),
        ),
      ),
  )
  .post(
    "/recruitment/applications/:id/withdraw",
    write,
    validate("param", idParam),
    validate("json", recruitmentApplicationStateSchema),
    async (c) =>
      c.json(
        hideMeetings(
          c,
          await withdrawApplication(
            c.var.db,
            c.var.workspace.id,
            viewerOf(c),
            c.req.valid("param").id,
            c.req.valid("json"),
          ),
        ),
      ),
  )
  .post(
    "/recruitment/applications/:id/reopen",
    write,
    validate("param", idParam),
    validate("json", recruitmentApplicationStateSchema),
    async (c) =>
      c.json(
        hideMeetings(
          c,
          await reopenApplication(
            c.var.db,
            c.var.workspace.id,
            viewerOf(c),
            c.req.valid("param").id,
            c.req.valid("json"),
          ),
        ),
      ),
  )
  .post(
    "/recruitment/applications/:id/hire",
    hire,
    manage,
    validate("param", idParam),
    validate("json", recruitmentHireSchema),
    async (c) => {
      // The hire creates a People staff record.
      assertModule(c, "people", "write");
      return c.json(
        hideMeetings(
          c,
          await hireApplication(
            c.var.db,
            c.var.workspace.id,
            viewerOf(c),
            c.req.valid("param").id,
            c.req.valid("json"),
          ),
        ),
      );
    },
  )
  .post(
    "/recruitment/applications/:id/interviews",
    write,
    validate("param", idParam),
    validate("json", recruitmentInterviewCreateSchema),
    async (c) => {
      const input = c.req.valid("json");
      assertLinks(c, input);
      return c.json(
        hideMeetings(
          c,
          await createInterview(
            c.var.db,
            c.var.workspace.id,
            viewerOf(c),
            c.var.activeModules,
            c.req.valid("param").id,
            input,
            emailNotifier(c.var),
          ),
        ),
        201,
      );
    },
  )
  .post(
    "/recruitment/applications/:id/offers",
    manage,
    validate("param", idParam),
    validate("json", recruitmentOfferCreateSchema),
    async (c) =>
      c.json(
        hideMeetings(
          c,
          await createOffer(
            c.var.db,
            c.var.workspace.id,
            viewerOf(c),
            c.req.valid("param").id,
            c.req.valid("json"),
          ),
        ),
        201,
      ),
  )
  // ── Interviews ──
  .get("/recruitment/interviews", validate("query", recruitmentInterviewListQuerySchema), async (c) => {
    const { interviews } = await listInterviews(
      c.var.db,
      c.var.workspace.id,
      viewerOf(c),
      c.req.valid("query"),
    );
    return c.json({ interviews: interviews.map((i) => hideUnreadableLinks(c, i, links)) });
  })
  .patch(
    "/recruitment/interviews/:id",
    write,
    validate("param", idParam),
    validate("json", recruitmentInterviewUpdateSchema),
    async (c) => {
      const input = c.req.valid("json");
      assertLinks(c, input);
      return c.json(
        hideMeetings(
          c,
          await updateInterview(
            c.var.db,
            c.var.workspace.id,
            viewerOf(c),
            c.var.activeModules,
            c.req.valid("param").id,
            input,
            emailNotifier(c.var),
          ),
        ),
      );
    },
  )
  .post(
    "/recruitment/interviews/:id/feedback",
    forbidTokens,
    write,
    validate("param", idParam),
    validate("json", recruitmentFeedbackSchema),
    async (c) =>
      c.json(
        hideMeetings(
          c,
          await submitFeedback(
            c.var.db,
            c.var.workspace.id,
            viewerOf(c),
            c.req.valid("param").id,
            c.req.valid("json"),
          ),
        ),
      ),
  )
  // ── Offers ──
  .patch(
    "/recruitment/offers/:id",
    manage,
    validate("param", idParam),
    validate("json", recruitmentOfferUpdateSchema),
    async (c) =>
      c.json(
        hideMeetings(
          c,
          await updateOffer(
            c.var.db,
            c.var.workspace.id,
            viewerOf(c),
            c.req.valid("param").id,
            c.req.valid("json"),
          ),
        ),
      ),
  );
