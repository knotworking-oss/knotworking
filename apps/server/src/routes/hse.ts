import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  effectiveFacilityLevel,
  hseCreateSchema,
  hseSaveSchema,
  hseActionSchema,
  hsePermitSignSchema,
  hsePageSchema,
  hseListSchema,
  hseEntrySchema,
  hsePermitCreateSchema,
  hsePermitSaveSchema,
  hsePermitCloseSchema,
  hsePermitListSchema,
  hseIncidentCreateSchema,
  hseIncidentSaveSchema,
  hseIncidentListSchema,
  hseIncidentOverviewQuerySchema,
  hasModuleLevel,
  hseIncidentActionCompleteSchema,
  hseIncidentActionCreateSchema,
  hseInjuriesSaveSchema,
  hseReportSchema,
} from "@knotworking/core";
import type { WorkspaceEnv } from "../env";
import {
  addIncidentAction,
  completeIncidentAction,
  hseIncidentOverview,
  incidentFollowUp,
  incidentForReader,
  PEOPLE_HURT_REASON_HIDDEN,
  reportHseIncident,
  saveIncidentInjuries,
} from "../services/hse-incident-follow-up";
import { facilityToday } from "../services/facility-time";
import { workspaceToday } from "../services/time-zone";
import { forbidTokens } from "../middleware/auth";
import { assertModule, canRead, requireModuleLevel } from "../middleware/modules";
import { validate } from "../validate";
import {
  createHseRecord,
  saveHseDraft,
  actHseRecord,
  getHseRecord,
  listHseRecords,
  hseHistory,
  listHseEntries,
  createHseEntry,
  voidHseEntry,
  createHsePermit,
  saveHsePermit,
  actHsePermit,
  getHsePermit,
  listHsePermits,
  hsePermitHistory,
} from "../services/hse";
import {
  createHseIncident,
  saveHseIncident,
  closeHseIncident,
  getHseIncident,
  listHseIncidents,
  hseIncidentHistory,
} from "../services/hse-incidents";
const id = z.object({ id: z.uuid() });
const actionParam = z.object({ id: z.uuid(), actionId: z.uuid() });
const incidentManagerAt = (c: Context<WorkspaceEnv>, facilityId: string | null | undefined) =>
  hasModuleLevel(
    effectiveFacilityLevel(c.var.workspace.modules.hse_incidents, c.var.facilities, facilityId),
    "manage",
  );
/** Health details and the people hurt: a signed-in `hse_incidents` manager with manage at the incident's facility. */
const canSeeRestrictedAt = (c: Context<WorkspaceEnv>, facilityId: string | null | undefined) =>
  c.var.credential.kind === "session" && incidentManagerAt(c, facilityId);
const incidentView = async (c: Context<WorkspaceEnv>, incidentId: string) => {
  const incident = await getHseIncident(c.var.db, c.var.workspace.id, incidentId, c.var.facilities);
  const allowed = canSeeRestrictedAt(c, incident.facilityId);
  const today = incident.facilityId
    ? await facilityToday(c.var.db, c.var.workspace.id, incident.facilityId)
    : await workspaceToday(c.var.db, c.var.workspace.id);
  const followUp = await incidentFollowUp(c.var.db, c.var.workspace.id, incidentId, {
    canSeeRestricted: allowed,
    today,
  });
  return { ...incidentForReader(incident, allowed), ...followUp, canSeeRestricted: allowed };
};
const manage = requireModuleLevel("hse", "manage");
// Permits are raised against an asset of the register: Assets is a soft dependency of HSE.
const assetsRead = requireModuleLevel("assets", "read");
export const hseRoutes = new Hono<WorkspaceEnv>()
  // Anyone with HSE write access (an agent too) reports an incident in which nobody was hurt; it
  // becomes a restricted incident. Only its reference comes back.
  .post("/hse/reports", validate("json", hseReportSchema), async (c) =>
    c.json(
      await reportHseIncident(
        c.var.db,
        c.var.workspace.id,
        c.var.user.id,
        c.req.valid("json"),
        c.var.facilities,
      ),
      201,
    ),
  )
  .get("/hse/registers", validate("query", hseListSchema), async (c) =>
    c.json(await listHseRecords(c.var.db, c.var.workspace.id, c.req.valid("query"), c.var.facilities)),
  )
  .post("/hse/registers", validate("json", hseCreateSchema), async (c) => {
    const input = c.req.valid("json");
    if (input.content.actionTaskIds.length) assertModule(c, "tasks", "read");
    if (input.content.supplierId) assertModule(c, "items", "read");
    return c.json(
      await createHseRecord(c.var.db, c.var.workspace.id, c.var.user.id, input, c.var.facilities),
      201,
    );
  })
  .get("/hse/registers/:id", validate("param", id), async (c) =>
    c.json(
      await getHseRecord(
        c.var.db,
        c.var.workspace.id,
        c.req.valid("param").id,
        canRead(c, "items"),
        c.var.facilities,
      ),
    ),
  )
  .put("/hse/registers/:id/draft", validate("param", id), validate("json", hseSaveSchema), async (c) => {
    const input = c.req.valid("json");
    if (input.content.actionTaskIds.length) assertModule(c, "tasks", "read");
    if (input.content.supplierId) assertModule(c, "items", "read");
    return c.json(
      await saveHseDraft(
        c.var.db,
        c.var.workspace.id,
        c.var.user.id,
        c.req.valid("param").id,
        input,
        c.var.facilities,
      ),
    );
  })
  .post(
    "/hse/registers/:id/approve",
    forbidTokens,
    manage,
    validate("param", id),
    validate("json", hseActionSchema),
    async (c) =>
      c.json(
        await actHseRecord(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
          "approve",
          canRead(c, "items"),
          c.var.facilities,
        ),
      ),
  )
  .post("/hse/registers/:id/review", validate("param", id), validate("json", hseActionSchema), async (c) =>
    c.json(
      await actHseRecord(
        c.var.db,
        c.var.workspace.id,
        c.var.user.id,
        c.req.valid("param").id,
        c.req.valid("json"),
        "review",
        true,
        c.var.facilities,
      ),
    ),
  )
  .post(
    "/hse/registers/:id/archive",
    forbidTokens,
    manage,
    validate("param", id),
    validate("json", hseActionSchema),
    async (c) =>
      c.json(
        await actHseRecord(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
          "archive",
          true,
          c.var.facilities,
        ),
      ),
  )
  .get("/hse/registers/:id/history", validate("param", id), validate("query", hsePageSchema), async (c) =>
    c.json(
      await hseHistory(
        c.var.db,
        c.var.workspace.id,
        c.req.valid("param").id,
        c.req.valid("query"),
        canRead(c, "items"),
        c.var.facilities,
      ),
    ),
  )
  .get("/hse/registers/:id/entries", validate("param", id), validate("query", hsePageSchema), async (c) =>
    c.json(
      await listHseEntries(
        c.var.db,
        c.var.workspace.id,
        c.req.valid("param").id,
        c.req.valid("query"),
        c.var.facilities,
      ),
    ),
  )
  .post(
    "/hse/registers/:id/entries",
    forbidTokens,
    validate("param", id),
    validate("json", hseEntrySchema),
    async (c) =>
      c.json(
        await createHseEntry(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
          c.var.facilities,
        ),
        201,
      ),
  )
  .post(
    "/hse/registers/:id/entries/:entryId/void",
    forbidTokens,
    manage,
    validate("param", id.extend({ entryId: z.uuid() })),
    validate("json", hseActionSchema),
    async (c) =>
      c.json(
        await voidHseEntry(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("param").entryId,
          c.req.valid("json"),
          c.var.facilities,
        ),
      ),
  )
  .get("/hse/permits", assetsRead, validate("query", hsePermitListSchema), async (c) =>
    c.json(await listHsePermits(c.var.db, c.var.workspace.id, c.req.valid("query"), c.var.facilities)),
  )
  .post("/hse/permits", assetsRead, validate("json", hsePermitCreateSchema), async (c) => {
    const input = c.req.valid("json");
    if (input.body.visitId) assertModule(c, "attendance", "read");
    return c.json(
      await createHsePermit(c.var.db, c.var.workspace.id, c.var.user.id, input, c.var.facilities),
      201,
    );
  })
  .get("/hse/permits/:id", assetsRead, validate("param", id), async (c) =>
    c.json(await getHsePermit(c.var.db, c.var.workspace.id, c.req.valid("param").id, c.var.facilities)),
  )
  .put(
    "/hse/permits/:id",
    assetsRead,
    validate("param", id),
    validate("json", hsePermitSaveSchema),
    async (c) => {
      const input = c.req.valid("json");
      if (input.body.visitId) assertModule(c, "attendance", "read");
      return c.json(
        await saveHsePermit(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          input,
          c.var.facilities,
        ),
      );
    },
  )
  .get(
    "/hse/permits/:id/history",
    assetsRead,
    validate("param", id),
    validate("query", hsePageSchema),
    async (c) =>
      c.json(
        await hsePermitHistory(
          c.var.db,
          c.var.workspace.id,
          c.req.valid("param").id,
          c.req.valid("query"),
          c.var.facilities,
        ),
      ),
  )
  .post(
    "/hse/permits/:id/issue",
    forbidTokens,
    manage,
    assetsRead,
    validate("param", id),
    validate("json", hsePermitSignSchema),
    async (c) => {
      const permit = await getHsePermit(
        c.var.db,
        c.var.workspace.id,
        c.req.valid("param").id,
        c.var.facilities,
      );
      if (permit.body.visitId) assertModule(c, "attendance", "read");
      return c.json(
        await actHsePermit(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          permit.id,
          c.req.valid("json"),
          "issue",
          canRead(c, "attendance"),
          c.var.workspace.availableModules,
          c.var.facilities,
        ),
      );
    },
  )
  .post(
    "/hse/permits/:id/suspend",
    forbidTokens,
    manage,
    assetsRead,
    validate("param", id),
    validate("json", hseActionSchema),
    async (c) =>
      c.json(
        await actHsePermit(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
          "suspend",
          false,
          [],
          c.var.facilities,
        ),
      ),
  )
  .post(
    "/hse/permits/:id/resume",
    forbidTokens,
    manage,
    assetsRead,
    validate("param", id),
    validate("json", hsePermitSignSchema),
    async (c) => {
      const permit = await getHsePermit(
        c.var.db,
        c.var.workspace.id,
        c.req.valid("param").id,
        c.var.facilities,
      );
      if (permit.body.visitId) assertModule(c, "attendance", "read");
      return c.json(
        await actHsePermit(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          permit.id,
          c.req.valid("json"),
          "resume",
          canRead(c, "attendance"),
          c.var.workspace.availableModules,
          c.var.facilities,
        ),
      );
    },
  )
  .post(
    "/hse/permits/:id/close",
    forbidTokens,
    manage,
    assetsRead,
    validate("param", id),
    validate("json", hsePermitCloseSchema),
    async (c) =>
      c.json(
        await actHsePermit(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
          "close",
          false,
          [],
          c.var.facilities,
        ),
      ),
  )
  .post(
    "/hse/permits/:id/cancel",
    forbidTokens,
    manage,
    assetsRead,
    validate("param", id),
    validate("json", hseActionSchema),
    async (c) =>
      c.json(
        await actHsePermit(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
          "cancel",
          false,
          [],
          c.var.facilities,
        ),
      ),
  );
export const hseIncidentRoutes = new Hono<WorkspaceEnv>()
  .get("/hse/incidents", forbidTokens, validate("query", hseIncidentListSchema), async (c) =>
    c.json(await listHseIncidents(c.var.db, c.var.workspace.id, c.req.valid("query"), c.var.facilities)),
  )
  // What needs attention (before `/:id`, which would otherwise take "overview" as an id).
  .get(
    "/hse/incidents/overview",
    forbidTokens,
    validate("query", hseIncidentOverviewQuerySchema),
    async (c) =>
      c.json(
        await hseIncidentOverview(
          c.var.db,
          c.var.workspace.id,
          await workspaceToday(c.var.db, c.var.workspace.id),
          c.var.facilities,
          c.req.valid("query").facilityIds,
        ),
      ),
  )
  .post("/hse/incidents", forbidTokens, validate("json", hseIncidentCreateSchema), async (c) => {
    const input = c.req.valid("json");
    const created = await createHseIncident(
      c.var.db,
      c.var.workspace.id,
      c.var.user.id,
      input,
      c.var.facilities,
    );
    return c.json(incidentForReader(created, canSeeRestrictedAt(c, created.facilityId)), 201);
  })
  .get("/hse/incidents/:id", forbidTokens, validate("param", id), async (c) =>
    c.json(await incidentView(c, c.req.valid("param").id)),
  )
  .put(
    "/hse/incidents/:id",
    forbidTokens,
    validate("param", id),
    validate("json", hseIncidentSaveSchema),
    async (c) => {
      const incidentId = c.req.valid("param").id;
      const input = c.req.valid("json");
      const current = await getHseIncident(c.var.db, c.var.workspace.id, incidentId, c.var.facilities);
      const saved = await saveHseIncident(c.var.db, c.var.workspace.id, c.var.user.id, incidentId, input, {
        canSeeRestricted: canSeeRestrictedAt(c, current.facilityId),
        access: c.var.facilities,
      });
      return c.json(incidentForReader(saved, canSeeRestrictedAt(c, saved.facilityId)));
    },
  )
  .post(
    "/hse/incidents/:id/close",
    forbidTokens,
    requireModuleLevel("hse_incidents", "manage"),
    validate("param", id),
    validate("json", hseActionSchema),
    async (c) => {
      const closed = await closeHseIncident(
        c.var.db,
        c.var.workspace.id,
        c.var.user.id,
        c.req.valid("param").id,
        c.req.valid("json"),
        c.var.facilities,
      );
      return c.json(incidentForReader(closed, canSeeRestrictedAt(c, closed.facilityId)));
    },
  )
  .get(
    "/hse/incidents/:id/history",
    forbidTokens,
    validate("param", id),
    validate("query", hsePageSchema),
    async (c) => {
      const { facilityId, ...history } = await hseIncidentHistory(
        c.var.db,
        c.var.workspace.id,
        c.req.valid("param").id,
        c.req.valid("query"),
        c.var.facilities,
      );
      const allowed = canSeeRestrictedAt(c, facilityId);
      return c.json({
        ...history,
        events: history.events.map((e) => ({
          ...e,
          reason: !allowed && e.action === "people_hurt_updated" ? PEOPLE_HURT_REASON_HIDDEN : e.reason,
          snapshot: incidentForReader(e.snapshot as { body?: unknown }, allowed) as Record<string, unknown>,
        })),
      });
    },
  )
  // Owned corrective actions: added with write access, completed by their owner or a manager.
  .post(
    "/hse/incidents/:id/actions",
    forbidTokens,
    validate("param", id),
    validate("json", hseIncidentActionCreateSchema),
    async (c) => {
      const incidentId = c.req.valid("param").id;
      await addIncidentAction(
        c.var.db,
        c.var.workspace.id,
        c.var.user.id,
        incidentId,
        c.req.valid("json"),
        c.var.facilities,
      );
      return c.json(await incidentView(c, incidentId), 201);
    },
  )
  .post(
    "/hse/incidents/:id/actions/:actionId/complete",
    forbidTokens,
    validate("param", actionParam),
    validate("json", hseIncidentActionCompleteSchema),
    async (c) => {
      const { id: incidentId, actionId } = c.req.valid("param");
      const current = await getHseIncident(c.var.db, c.var.workspace.id, incidentId, c.var.facilities);
      await completeIncidentAction(
        c.var.db,
        c.var.workspace.id,
        c.var.user.id,
        incidentId,
        actionId,
        c.req.valid("json"),
        { isManager: incidentManagerAt(c, current.facilityId), access: c.var.facilities },
      );
      return c.json(await incidentView(c, incidentId));
    },
  )
  // The people hurt and the worst outcome together: a signed-in manager.
  .put(
    "/hse/incidents/:id/injuries",
    forbidTokens,
    requireModuleLevel("hse_incidents", "manage"),
    validate("param", id),
    validate("json", hseInjuriesSaveSchema),
    async (c) => {
      const incidentId = c.req.valid("param").id;
      await saveIncidentInjuries(
        c.var.db,
        c.var.workspace.id,
        c.var.user.id,
        incidentId,
        c.req.valid("json"),
        c.var.facilities,
      );
      return c.json(await incidentView(c, incidentId));
    },
  );
