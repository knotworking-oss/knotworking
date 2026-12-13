import type { Context } from "hono";
import { Hono } from "hono";
import type { WorkspaceEnv } from "../env";
import { ApiError } from "../errors";
import { rateLimit } from "../middleware/rate-limit";
import { requireAdmin } from "../middleware/roles";
import {
  MANUAL_MAX_BATCHES,
  privacyMaintenanceStatus,
  runPrivacyMaintenance,
} from "../services/privacy-maintenance";

/** Manual runs per workspace per minute, in this process (the worker runs anyway). */
export const MANUAL_RUNS_PER_MINUTE = 5;

/**
 * Visitor and candidate retention for owners and admins (services/privacy-maintenance.ts). The
 * status gives times and counts only: the last run, the last success and what is due now.
 */
export const privacyMaintenanceRoutes = new Hono<WorkspaceEnv>()
  .get("/privacy-maintenance", requireAdmin, async (c) =>
    c.json(await privacyMaintenanceStatus(c.var.db, c.var.workspace.id)),
  )
  /**
   * Runs this workspace's pass now, at most `MANUAL_MAX_BATCHES` batches of each kind (the timer
   * continues a larger backlog: `lastSuccess.drained` is then false). `409
   * privacy_maintenance_busy` while another process is working on the workspace.
   */
  .post(
    "/privacy-maintenance/run",
    requireAdmin,
    rateLimit({
      max: MANUAL_RUNS_PER_MINUTE,
      windowMs: 60_000,
      key: (c) => (c as Context<WorkspaceEnv>).var.workspace.id,
    }),
    async (c) => {
      const report = await runPrivacyMaintenance(c.var.db, {
        workspaceId: c.var.workspace.id,
        storage: c.var.storage,
        maxBatches: MANUAL_MAX_BATCHES,
      });
      if (report.busy > 0)
        throw new ApiError(
          409,
          "privacy_maintenance_busy",
          "Privacy maintenance is already running for this workspace. Check the status again shortly.",
        );
      return c.json(await privacyMaintenanceStatus(c.var.db, c.var.workspace.id));
    },
  );
