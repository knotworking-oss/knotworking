import {
  fieldDispatchSchema,
  fieldJobCancelSchema,
  fieldJobChecklistSchema,
  fieldJobCreateSchema,
  fieldJobListSchema,
  fieldJobPartSchema,
  fieldJobScheduleSchema,
  fieldJobSignOffSchema,
  fieldJobStepSchema,
  fieldJobTimeSchema,
  fieldJobTypeCreateSchema,
  fieldJobTypeUpdateSchema,
  fieldJobUpdateSchema,
  fieldScheduleCreateSchema,
  fieldScheduleListSchema,
  fieldScheduleUpdateSchema,
  type FieldJobStepInput,
} from "@knotworking/core";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { WorkspaceEnv } from "../env";
import { forbidTokens } from "../middleware/auth";
import { assertModule, canRead, requireModuleLevel } from "../middleware/modules";
import { personOrToken } from "../middleware/token-actions";
import {
  addPart,
  cancelJob,
  createJob,
  createJobType,
  createSchedule,
  dispatchBoard,
  generateSchedule,
  getJob,
  listJobs,
  listJobTypes,
  listSchedules,
  logJobTime,
  myJobs,
  recordJobChecklist,
  removePart,
  scheduleJob,
  signOffJob,
  stepJob,
  updateJob,
  updateJobType,
  updateSchedule,
  type FieldLinks,
} from "../services/field-service";
import { validate } from "../validate";

const id = z.object({ id: z.uuid().toLowerCase() });
const partParam = z.object({ id: z.uuid().toLowerCase(), partId: z.uuid().toLowerCase() });
const manage = requireModuleLevel("field_service", "manage");
// Writes are off for API tokens until an owner or admin allows them (Settings → API access).
const jobs = personOrToken("field_service.jobs");
const setup = personOrToken("field_service.manage");

/** The soft dependencies the caller can read: linked records resolve only then. */
const linksOf = (c: Context<WorkspaceEnv>): FieldLinks => ({
  items: canRead(c, "items"),
  assets: canRead(c, "assets"),
  checklists: canRead(c, "checklists"),
  time: canRead(c, "time"),
  invoicing: canRead(c, "invoicing"),
  serviceDesk: canRead(c, "service_desk"),
  contracts: canRead(c, "contracts"),
});

/** Linking a record of a soft dependency needs read access to its module (404 when it is off). */
function assertLinks(
  c: Context<WorkspaceEnv>,
  input: {
    assetIds?: readonly string[] | undefined;
    contractId?: string | null | undefined;
    ticketTaskId?: string | null | undefined;
  },
) {
  if (input.assetIds?.length) assertModule(c, "assets", "read");
  if (input.contractId) assertModule(c, "contracts", "read");
  if (input.ticketTaskId) assertModule(c, "service_desk", "read");
}

type Step = "en_route" | "on_site" | "completed" | "reopen";
const stepped = (c: Context<WorkspaceEnv>, kind: Step, jobId: string, input: FieldJobStepInput) =>
  stepJob(c.var.db, c.var.workspace.id, c.var.user.id, jobId, kind, input, linksOf(c));

export const fieldServiceRoutes = new Hono<WorkspaceEnv>()
  // ─── Job types ────────────────────────────────────────────────────────────
  .get("/field-service/types", async (c) =>
    c.json(await listJobTypes(c.var.db, c.var.workspace.id, linksOf(c))),
  )
  .post("/field-service/types", setup, manage, validate("json", fieldJobTypeCreateSchema), async (c) => {
    const input = c.req.valid("json");
    if (input.checklistTemplateId) assertModule(c, "checklists", "read");
    return c.json(await createJobType(c.var.db, c.var.workspace.id, c.var.user.id, input, linksOf(c)), 201);
  })
  .patch(
    "/field-service/types/:id",
    setup,
    manage,
    validate("param", id),
    validate("json", fieldJobTypeUpdateSchema),
    async (c) => {
      const input = c.req.valid("json");
      if (input.checklistTemplateId !== undefined) assertModule(c, "checklists", "read");
      return c.json(
        await updateJobType(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          input,
          linksOf(c),
        ),
      );
    },
  )
  // ─── Boards ───────────────────────────────────────────────────────────────
  .get("/field-service/dispatch", validate("query", fieldDispatchSchema), async (c) =>
    c.json(await dispatchBoard(c.var.db, c.var.workspace.id, c.var.activeModules, c.req.valid("query"))),
  )
  .get("/field-service/my-jobs", async (c) =>
    c.json(await myJobs(c.var.db, c.var.workspace.id, c.var.user.id)),
  )
  // ─── Jobs ─────────────────────────────────────────────────────────────────
  .get("/field-service/jobs", validate("query", fieldJobListSchema), async (c) =>
    c.json(await listJobs(c.var.db, c.var.workspace.id, c.req.valid("query"), linksOf(c))),
  )
  .post("/field-service/jobs", jobs, validate("json", fieldJobCreateSchema), async (c) => {
    const input = c.req.valid("json");
    assertLinks(c, input);
    return c.json(await createJob(c.var.db, c.var.workspace.id, c.var.user.id, input, linksOf(c)), 201);
  })
  .get("/field-service/jobs/:id", validate("param", id), async (c) =>
    c.json(await getJob(c.var.db, c.var.workspace.id, c.req.valid("param").id, linksOf(c))),
  )
  .patch(
    "/field-service/jobs/:id",
    jobs,
    validate("param", id),
    validate("json", fieldJobUpdateSchema),
    async (c) => {
      const input = c.req.valid("json");
      // Changing (or clearing) a link is reading its module.
      if (input.assetIds !== undefined) assertModule(c, "assets", "read");
      if (input.contractId !== undefined) assertModule(c, "contracts", "read");
      return c.json(
        await updateJob(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          input,
          linksOf(c),
        ),
      );
    },
  )
  .post(
    "/field-service/jobs/:id/schedule",
    jobs,
    validate("param", id),
    validate("json", fieldJobScheduleSchema),
    async (c) =>
      c.json(
        await scheduleJob(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.var.activeModules,
          c.req.valid("param").id,
          c.req.valid("json"),
          linksOf(c),
        ),
      ),
  )
  .post(
    "/field-service/jobs/:id/en-route",
    jobs,
    validate("param", id),
    validate("json", fieldJobStepSchema),
    async (c) => c.json(await stepped(c, "en_route", c.req.valid("param").id, c.req.valid("json"))),
  )
  // Arrival and departure attest that a person was there: never an API token.
  .post(
    "/field-service/jobs/:id/arrive",
    forbidTokens,
    validate("param", id),
    validate("json", fieldJobStepSchema),
    async (c) => c.json(await stepped(c, "on_site", c.req.valid("param").id, c.req.valid("json"))),
  )
  .post(
    "/field-service/jobs/:id/depart",
    forbidTokens,
    validate("param", id),
    validate("json", fieldJobStepSchema),
    async (c) => c.json(await stepped(c, "completed", c.req.valid("param").id, c.req.valid("json"))),
  )
  .post(
    "/field-service/jobs/:id/reopen",
    jobs,
    validate("param", id),
    validate("json", fieldJobStepSchema),
    async (c) => c.json(await stepped(c, "reopen", c.req.valid("param").id, c.req.valid("json"))),
  )
  .post(
    "/field-service/jobs/:id/cancel",
    jobs,
    validate("param", id),
    validate("json", fieldJobCancelSchema),
    async (c) =>
      c.json(
        await cancelJob(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
          linksOf(c),
        ),
      ),
  )
  .post(
    "/field-service/jobs/:id/parts",
    jobs,
    validate("param", id),
    validate("json", fieldJobPartSchema),
    async (c) => {
      const input = c.req.valid("json");
      if (input.itemId) assertModule(c, "items", "read");
      return c.json(
        await addPart(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          input,
          linksOf(c),
        ),
        201,
      );
    },
  )
  .delete("/field-service/jobs/:id/parts/:partId", jobs, validate("param", partParam), async (c) => {
    const { id: jobId, partId } = c.req.valid("param");
    return c.json(await removePart(c.var.db, c.var.workspace.id, c.var.user.id, jobId, partId, linksOf(c)));
  })
  // The customer's sign-off is captured by a signed-in person.
  .post(
    "/field-service/jobs/:id/sign-off",
    forbidTokens,
    validate("param", id),
    validate("json", fieldJobSignOffSchema),
    async (c) =>
      c.json(
        await signOffJob(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
          linksOf(c),
        ),
      ),
  )
  .post(
    "/field-service/jobs/:id/checklist",
    forbidTokens,
    validate("param", id),
    validate("json", fieldJobChecklistSchema),
    async (c) => {
      assertModule(c, "checklists", "write");
      return c.json(
        await recordJobChecklist(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
          linksOf(c),
        ),
        201,
      );
    },
  )
  .post(
    "/field-service/jobs/:id/time",
    validate("param", id),
    validate("json", fieldJobTimeSchema),
    async (c) => {
      const input = c.req.valid("json");
      assertModule(c, "time", "write");
      if (input.teamId) assertModule(c, "tasks", "write");
      return c.json(
        await logJobTime(
          c.var.db,
          c.var.workspace.id,
          { id: c.var.user.id, role: c.var.workspace.role },
          c.req.valid("param").id,
          input,
          linksOf(c),
        ),
        201,
      );
    },
  )
  // ─── Recurring jobs ───────────────────────────────────────────────────────
  .get("/field-service/schedules", validate("query", fieldScheduleListSchema), async (c) =>
    c.json(await listSchedules(c.var.db, c.var.workspace.id, c.req.valid("query"), linksOf(c))),
  )
  .post("/field-service/schedules", setup, manage, validate("json", fieldScheduleCreateSchema), async (c) => {
    const input = c.req.valid("json");
    assertLinks(c, input);
    return c.json(await createSchedule(c.var.db, c.var.workspace.id, c.var.user.id, input, linksOf(c)), 201);
  })
  .patch(
    "/field-service/schedules/:id",
    setup,
    manage,
    validate("param", id),
    validate("json", fieldScheduleUpdateSchema),
    async (c) => {
      const input = c.req.valid("json");
      if (input.contractId !== undefined) assertModule(c, "contracts", "read");
      return c.json(
        await updateSchedule(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          input,
          linksOf(c),
        ),
      );
    },
  )
  .post("/field-service/schedules/:id/generate", setup, manage, validate("param", id), async (c) =>
    c.json(await generateSchedule(c.var.db, c.var.workspace.id, c.var.user.id, c.req.valid("param").id), 201),
  );
