import {
  riskActionSchema,
  riskControlSchema,
  riskCreateTaskSchema,
  riskListSchema,
  riskMatrixUpdateSchema,
  riskPageSchema,
  riskReferenceSchema,
  riskReviewSchema,
  riskUpdateSchema,
  riskWriteSchema,
} from "@knotworking/core";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { WorkspaceEnv } from "../env";
import { forbidTokens } from "../middleware/auth";
import { assertModule, canRead, requireModuleLevel } from "../middleware/modules";
import { personOrToken } from "../middleware/token-actions";
import { todayIn } from "../middleware/workspace";
import { deliverNotifications } from "../services/notifications";
import {
  addRiskReference,
  createRisk,
  createRiskTask,
  getRiskDetail,
  getRiskMatrix,
  listRiskActivity,
  listRiskReviews,
  listRisks,
  recordRiskReview,
  removeRiskChild,
  riskHeatMap,
  saveRiskAction,
  saveRiskControl,
  saveRiskMatrix,
  updateRisk,
} from "../services/risk-register";
import { validate } from "../validate";

const id = z.uuid().toLowerCase();
const riskParam = z.object({ id });
const childParam = riskParam.extend({ childId: id });
const path = "/risk/risks/:id";
const actor = (c: Context<WorkspaceEnv>) => ({ id: c.var.user.id, source: c.var.credential.kind });
const refModule = { objective: "governance", hse_record: "hse" } as const;

export const riskRegisterRoutes = new Hono<WorkspaceEnv>()
  .get("/risk/matrix", async (c) => c.json(await getRiskMatrix(c.var.db, c.var.workspace.id)))
  .put(
    "/risk/matrix",
    requireModuleLevel("risk", "manage"),
    personOrToken("risk.manage_matrix"),
    validate("json", riskMatrixUpdateSchema),
    async (c) => c.json(await saveRiskMatrix(c.var.db, c.var.workspace.id, actor(c), c.req.valid("json"))),
  )
  .get("/risk/heat-map", async (c) => c.json(await riskHeatMap(c.var.db, c.var.workspace.id)))
  .get("/risk/risks", validate("query", riskListSchema), async (c) =>
    c.json(await listRisks(c.var.db, c.var.workspace.id, todayIn(c), c.req.valid("query"))),
  )
  .post("/risk/risks", validate("json", riskWriteSchema), async (c) =>
    c.json(await createRisk(c.var.db, c.var.workspace.id, actor(c), c.req.valid("json"), todayIn(c)), 201),
  )
  .get(path, validate("param", riskParam), async (c) =>
    c.json(
      await getRiskDetail(c.var.db, c.var.workspace.id, c.req.valid("param").id, {
        tasks: canRead(c, "tasks"),
        governance: canRead(c, "governance"),
        hse: canRead(c, "hse"),
        facilities: c.var.facilities,
      }),
    ),
  )
  .patch(path, validate("param", riskParam), validate("json", riskUpdateSchema), async (c) =>
    c.json(
      await updateRisk(
        c.var.db,
        c.var.workspace.id,
        c.req.valid("param").id,
        actor(c),
        c.req.valid("json"),
        todayIn(c),
      ),
    ),
  )
  .post(`${path}/controls`, validate("param", riskParam), validate("json", riskControlSchema), async (c) =>
    c.json(
      await saveRiskControl(
        c.var.db,
        c.var.workspace.id,
        c.req.valid("param").id,
        actor(c),
        c.req.valid("json"),
      ),
      201,
    ),
  )
  .put(
    `${path}/controls/:childId`,
    validate("param", childParam),
    validate("json", riskControlSchema),
    async (c) => {
      const { id, childId } = c.req.valid("param");
      return c.json(
        await saveRiskControl(c.var.db, c.var.workspace.id, id, actor(c), c.req.valid("json"), childId),
      );
    },
  )
  .delete(`${path}/controls/:childId`, validate("param", childParam), async (c) => {
    const { id, childId } = c.req.valid("param");
    return c.json(await removeRiskChild(c.var.db, c.var.workspace.id, id, childId, actor(c), "control"));
  })
  .post(`${path}/actions`, validate("param", riskParam), validate("json", riskActionSchema), async (c) => {
    const input = c.req.valid("json");
    if (input.taskId) assertModule(c, "tasks", "read");
    return c.json(
      await saveRiskAction(c.var.db, c.var.workspace.id, c.req.valid("param").id, actor(c), input),
      201,
    );
  })
  .put(
    `${path}/actions/:childId`,
    validate("param", childParam),
    validate("json", riskActionSchema),
    async (c) => {
      const { id, childId } = c.req.valid("param");
      const input = c.req.valid("json");
      if (input.taskId !== undefined) assertModule(c, "tasks", "read");
      return c.json(await saveRiskAction(c.var.db, c.var.workspace.id, id, actor(c), input, childId));
    },
  )
  .delete(`${path}/actions/:childId`, validate("param", childParam), async (c) => {
    const { id, childId } = c.req.valid("param");
    return c.json(await removeRiskChild(c.var.db, c.var.workspace.id, id, childId, actor(c), "action"));
  })
  .post(
    `${path}/actions/:childId/task`,
    personOrToken("risk.create_task"),
    validate("param", childParam),
    validate("json", riskCreateTaskSchema),
    async (c) => {
      assertModule(c, "tasks", "write");
      const { id, childId } = c.req.valid("param");
      return c.json(
        await createRiskTask(
          c.var.db,
          c.var.workspace.id,
          id,
          childId,
          actor(c),
          c.req.valid("json"),
          (rows) => {
            void deliverNotifications(c.var.db, rows);
          },
        ),
        201,
      );
    },
  )
  .post(
    `${path}/references`,
    validate("param", riskParam),
    validate("json", riskReferenceSchema),
    async (c) => {
      const input = c.req.valid("json");
      assertModule(c, refModule[input.kind], "read");
      return c.json(
        await addRiskReference(
          c.var.db,
          c.var.workspace.id,
          c.req.valid("param").id,
          actor(c),
          input,
          c.var.facilities,
        ),
        201,
      );
    },
  )
  .delete(`${path}/references/:childId`, validate("param", childParam), async (c) => {
    const { id, childId } = c.req.valid("param");
    return c.json(
      await removeRiskChild(c.var.db, c.var.workspace.id, id, childId, actor(c), "reference", (kind) =>
        assertModule(c, refModule[kind], "read"),
      ),
    );
  })
  .get(`${path}/reviews`, validate("param", riskParam), validate("query", riskPageSchema), async (c) =>
    c.json(
      await listRiskReviews(c.var.db, c.var.workspace.id, c.req.valid("param").id, c.req.valid("query")),
    ),
  )
  .post(
    `${path}/reviews`,
    forbidTokens,
    validate("param", riskParam),
    validate("json", riskReviewSchema),
    async (c) =>
      c.json(
        await recordRiskReview(
          c.var.db,
          c.var.workspace.id,
          c.req.valid("param").id,
          actor(c),
          c.req.valid("json"),
          todayIn(c),
        ),
        201,
      ),
  )
  .get(`${path}/activity`, validate("param", riskParam), validate("query", riskPageSchema), async (c) =>
    c.json(
      await listRiskActivity(c.var.db, c.var.workspace.id, c.req.valid("param").id, c.req.valid("query")),
    ),
  );
