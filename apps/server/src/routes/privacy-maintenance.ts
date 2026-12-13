import { Hono } from "hono";
import type { WorkspaceEnv } from "../env";
import { requireAdmin } from "../middleware/roles";
import { privacyMaintenanceStatus, runPrivacyMaintenance } from "../services/privacy-maintenance";

/**
 * Visitor and candidate retention for owners and admins (services/privacy-maintenance.ts). The
 * status gives times and counts only: the last run, the last success and what is due now.
 */
export const privacyMaintenanceRoutes = new Hono<WorkspaceEnv>()
  .get("/privacy-maintenance", requireAdmin, async (c) =>
    c.json(await privacyMaintenanceStatus(c.var.db, c.var.workspace.id)),
  )
  // Runs this workspace's pass now (it also runs on a timer in every API process). Idempotent.
  .post("/privacy-maintenance/run", requireAdmin, async (c) => {
    await runPrivacyMaintenance(c.var.db, { workspaceId: c.var.workspace.id, storage: c.var.storage });
    return c.json(await privacyMaintenanceStatus(c.var.db, c.var.workspace.id));
  });
