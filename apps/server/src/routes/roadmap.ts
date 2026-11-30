import {
  initiativeSchema,
  roadmapGoalSchema,
  roadmapGoalTargetSchema,
  roadmapHoursSchema,
  roadmapWorkloadQuerySchema,
} from "@knotworking/core";
import { Hono } from "hono";
import { z } from "zod";
import type { WorkspaceEnv } from "../env";
import { canRead, requireModuleLevel } from "../middleware/modules";
import { todayIn } from "../middleware/workspace";
import {
  changeInitiative,
  listInitiatives,
  listRoadmapGoals,
  roadmapOverview,
  setRoadmapGoal,
} from "../services/roadmap";
import { listRoadmapHours, roadmapWorkload, setRoadmapHours } from "../services/roadmap-workload";
import { validate } from "../validate";

const idParam = z.object({ id: z.uuid() });
const goalParam = idParam.extend({ target: roadmapGoalTargetSchema });
const manage = requireModuleLevel("roadmap", "manage");

export const roadmapRoutes = new Hono<WorkspaceEnv>()
  .get("/roadmap", async (c) =>
    c.json({
      ...(await roadmapOverview(c.var.db, c.var.workspace.id, canRead(c, "governance"))),
      today: todayIn(c),
    }),
  )
  .get("/roadmap/initiatives", async (c) =>
    c.json({ initiatives: await listInitiatives(c.var.db, c.var.workspace.id) }),
  )
  .post("/roadmap/initiatives", manage, validate("json", initiativeSchema), async (c) =>
    c.json(
      await changeInitiative(c.var.db, c.var.workspace.id, c.var.user.id, null, c.req.valid("json")),
      201,
    ),
  )
  .put(
    "/roadmap/initiatives/:id",
    manage,
    validate("param", idParam),
    validate("json", initiativeSchema),
    async (c) =>
      c.json(
        await changeInitiative(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
        ),
      ),
  )
  .delete("/roadmap/initiatives/:id", manage, validate("param", idParam), async (c) => {
    await changeInitiative(c.var.db, c.var.workspace.id, c.var.user.id, c.req.valid("param").id, null);
    return c.body(null, 204);
  })
  .get("/roadmap/goals", requireModuleLevel("governance", "read"), async (c) =>
    c.json({ links: await listRoadmapGoals(c.var.db, c.var.workspace.id) }),
  )
  .put(
    "/roadmap/goals/:target/:id",
    manage,
    requireModuleLevel("governance", "read"),
    validate("param", goalParam),
    validate("json", roadmapGoalSchema),
    async (c) => {
      const { target, id } = c.req.valid("param");
      await setRoadmapGoal(
        c.var.db,
        c.var.workspace.id,
        c.var.user.id,
        target,
        id,
        c.req.valid("json").objectiveId,
      );
      return c.json({ ok: true });
    },
  )
  .get("/roadmap/workload", validate("query", roadmapWorkloadQuerySchema), async (c) =>
    c.json(
      await roadmapWorkload(
        c.var.db,
        c.var.workspace.id,
        c.req.valid("query"),
        canRead(c, "workforce") && c.var.activeModules.includes("workforce_hr"),
      ),
    ),
  )
  .get("/roadmap/hours", manage, async (c) =>
    c.json({ hours: await listRoadmapHours(c.var.db, c.var.workspace.id) }),
  )
  .put(
    "/roadmap/hours/:id",
    manage,
    validate("param", idParam),
    validate("json", roadmapHoursSchema),
    async (c) => {
      await setRoadmapHours(
        c.var.db,
        c.var.workspace.id,
        c.var.user.id,
        c.req.valid("param").id,
        c.req.valid("json").minutes,
      );
      return c.json({ ok: true });
    },
  );
