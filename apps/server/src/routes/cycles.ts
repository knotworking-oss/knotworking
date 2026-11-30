import { cycleSettingsSchema, cycleTaskPatchSchema } from "@knotworking/core";
import { Hono } from "hono";
import { z } from "zod";
import type { WorkspaceEnv } from "../env";
import { forbidTokens } from "../middleware/auth";
import { requireModuleLevel } from "../middleware/modules";
import { requireAdmin, requireWriter } from "../middleware/roles";
import { listCycleReports, patchCycleTask, setCycleSettings } from "../services/cycles";
import { validate } from "../validate";

const team = z.object({ teamId: z.uuid().toLowerCase() });

export const cycleRoutes = new Hono<WorkspaceEnv>()
  .get(
    "/cycles/:teamId/reports",
    requireModuleLevel("tasks", "read"),
    validate("param", team),
    validate(
      "query",
      z.object({
        before: z.coerce.number().int().min(1).max(2_147_483_647).optional(),
        limit: z.coerce.number().int().min(1).max(20).default(5),
      }),
    ),
    async (c) => {
      const { teamId } = c.req.valid("param");
      const query = c.req.valid("query");
      const report = await c.var.db.transaction(
        (tx) => listCycleReports(tx, c.var.workspace.id, teamId, query),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
      return c.json(report);
    },
  )
  .put(
    "/cycles/:teamId/settings",
    forbidTokens,
    requireAdmin,
    requireModuleLevel("cycles", "manage"),
    requireModuleLevel("tasks", "read"),
    validate("param", team),
    validate("json", cycleSettingsSchema),
    async (c) =>
      c.json(
        await setCycleSettings(
          c.var.db,
          c.var.workspace.id,
          c.req.valid("param").teamId,
          c.var.user.id,
          c.req.valid("json"),
        ),
      ),
  )
  .patch(
    "/cycles/:teamId/tasks/:taskId",
    forbidTokens,
    requireWriter,
    requireModuleLevel("tasks", "write"),
    validate("param", team.extend({ taskId: z.uuid().toLowerCase() })),
    validate("json", cycleTaskPatchSchema),
    async (c) => {
      const { teamId, taskId } = c.req.valid("param");
      return c.json(
        await patchCycleTask(
          c.var.db,
          c.var.workspace.id,
          teamId,
          taskId,
          c.var.user.id,
          c.req.valid("json"),
        ),
      );
    },
  );
