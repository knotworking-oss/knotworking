import {
  addDays,
  daysBetween,
  facilityCreateSchema,
  facilitySettingsUpdateSchema,
  facilityUpdateSchema,
  hasModuleLevel,
} from "@knotworking/core";
import {
  despatches,
  despatchLines,
  lockWorkspaceLog,
  purchaseOrders,
  recordChanges,
  productionLines,
  workforceShifts,
  stockLocations,
  workspaceMembers,
  workspaces,
} from "@knotworking/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { Hono, type Context, type Next } from "hono";
import { z } from "zod";
import type { WorkspaceEnv } from "../env";
import { ApiError, badRequest, notFound } from "../errors";
import { forbidTokens } from "../middleware/auth";
import { assertFacility } from "../middleware/facilities";
import { assertModule, canRead } from "../middleware/modules";
import { requireAdmin } from "../middleware/roles";
import { todayIn } from "../middleware/workspace";
import {
  createFacility,
  facilityLines,
  facilityLocations,
  facilityProductionReport,
  facilityStockReport,
  getVisibleFacility,
  listVisibleFacilities,
  updateFacility,
  updateFacilitySettings,
} from "../services/facilities";
import { isAdmin } from "../services/members";
import { refuseLineMoveWithCards } from "../services/ports/routings";
import { validate } from "../validate";

const idParam = z.object({ id: z.uuid() });
const scopeParam = z.object({ scope: z.union([z.literal("all"), z.uuid()]) });
const assignmentInput = z.object({ facilityId: z.uuid().nullable() });
const reportQuery = z.object({ offset: z.coerce.number().int().min(0).max(2_000_000_000).default(0) });
const reportDate = z.iso.date().refine((date) => !date.startsWith("0000"), "Choose a year from 0001 to 9999");
const planQuery = reportQuery.extend({ from: reportDate.optional(), to: reportDate.optional() });

/** A facility of this workspace the caller can see (admins see all), or 404. */
const findFacility = (c: Context<WorkspaceEnv>, id: string) =>
  getVisibleFacility(c.var.db, c.var.workspace.id, c.var.facilities, id);

/**
 * The facility reports and assignments stay session-only, and need Stock or Production, as before
 * facilities became a platform concept (docs/facilities.md).
 */
const reportAccess = async (c: Context<WorkspaceEnv>, next: Next) => {
  c.header("Cache-Control", "private, no-store");
  if (!canRead(c, "stock") && !canRead(c, "production")) throw notFound("Facilities");
  await next();
};

/** `all` (the caller's visible facilities together), or one visible facility. */
async function reportFacility(c: Context<WorkspaceEnv>, scope: string) {
  if (scope === "all") return undefined;
  assertFacility(c, scope, "read", "Facility");
  return (await findFacility(c, scope)).id;
}

/**
 * The facility register (docs/facilities.md). Every member reads the facilities they can see, with
 * their cap at each (tokens too, narrowed by their allowlist); owners and admins create, change,
 * archive and assign them, and set the primary facility and the UI noun.
 */
export const facilityRoutes = new Hono<WorkspaceEnv>()
  .get("/facilities", async (c) => {
    const { db, workspace } = c.var;
    const [visible, [settings], [membership]] = await Promise.all([
      listVisibleFacilities(db, workspace.id, c.var.facilities),
      db
        .select({ primaryFacilityId: workspaces.primaryFacilityId, facilityNoun: workspaces.facilityNoun })
        .from(workspaces)
        .where(eq(workspaces.id, workspace.id)),
      db
        .select({ defaultFacilityId: workspaceMembers.defaultFacilityId })
        .from(workspaceMembers)
        .where(
          and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.userId, c.var.user.id)),
        ),
    ]);
    const defaultFacilityId = membership?.defaultFacilityId ?? null;
    const isVisible = (id: string | null) => visible.some((f) => f.id === id);
    c.header("Cache-Control", "private, no-store");
    return c.json({
      facilities: visible,
      // Null when the caller can't see it: an invisible facility's id never leaves the server.
      primaryFacilityId: isVisible(settings!.primaryFacilityId) ? settings!.primaryFacilityId : null,
      facilityNoun: settings!.facilityNoun,
      // Where the caller's switcher starts (and MCP's `facility` default), while they can see it.
      defaultFacilityId: isVisible(defaultFacilityId) ? defaultFacilityId : null,
      allFacilities: c.var.facilities.all,
      canManage: isAdmin(workspace.role),
      stock: canRead(c, "stock"),
      production: canRead(c, "production"),
    });
  })
  .post("/facilities", requireAdmin, validate("json", facilityCreateSchema), async (c) =>
    c.json(await createFacility(c.var.db, c.var.workspace.id, c.var.user.id, c.req.valid("json")), 201),
  )
  .patch("/facilities/settings", requireAdmin, validate("json", facilitySettingsUpdateSchema), async (c) =>
    c.json(await updateFacilitySettings(c.var.db, c.var.workspace.id, c.var.user.id, c.req.valid("json"))),
  )
  .get("/facilities/assignments", forbidTokens, reportAccess, requireAdmin, async (c) => {
    const { db, workspace } = c.var;
    const [locations, lines] = await Promise.all([
      canRead(c, "stock") ? facilityLocations(db, workspace.id) : [],
      canRead(c, "production") ? facilityLines(db, workspace.id) : [],
    ]);
    return c.json({
      locations,
      lines,
      canAssignStock: hasModuleLevel(workspace.modules.stock, "manage"),
      canAssignProduction: hasModuleLevel(workspace.modules.production, "manage"),
    });
  })
  .put(
    "/facilities/assignments/stock/:id",
    forbidTokens,
    reportAccess,
    requireAdmin,
    validate("param", idParam),
    validate("json", assignmentInput),
    async (c) => {
      assertModule(c, "stock", "manage");
      const { db, workspace } = c.var;
      const { id } = c.req.valid("param");
      const { facilityId } = c.req.valid("json");
      if (!facilityId) throw badRequest("Choose a facility for the stock location");
      await db.transaction(async (tx) => {
        await lockWorkspaceLog(tx, workspace.id);
        const facility = await getVisibleFacility(tx, workspace.id, c.var.facilities, facilityId);
        if (facility.status !== "active") throw badRequest("Choose an active facility");
        const [location] = await tx
          .select()
          .from(stockLocations)
          .where(
            and(
              eq(stockLocations.workspaceId, workspace.id),
              eq(stockLocations.id, id),
              isNull(stockLocations.deletedAt),
            ),
          );
        if (!location) throw notFound("Stock location");
        if (location.facilityId !== facilityId) {
          const [openOrder] = await tx
            .select({ id: purchaseOrders.id, reference: purchaseOrders.reference })
            .from(purchaseOrders)
            .where(
              and(
                eq(purchaseOrders.workspaceId, workspace.id),
                eq(purchaseOrders.deliveryLocationId, id),
                inArray(purchaseOrders.status, ["draft", "sent"]),
                isNull(purchaseOrders.deletedAt),
              ),
            )
            .limit(1);
          if (openOrder) {
            throw new ApiError(
              409,
              "location_has_open_orders",
              `${openOrder.reference} still delivers to ${location.name}; change its delivery location before moving this location to another facility`,
            );
          }
          const [draftDespatch] = await tx
            .select({ id: despatches.id, reference: despatches.reference })
            .from(despatchLines)
            .innerJoin(despatches, eq(despatches.id, despatchLines.despatchId))
            .where(
              and(
                eq(despatchLines.workspaceId, workspace.id),
                eq(despatches.workspaceId, workspace.id),
                eq(despatchLines.locationId, id),
                eq(despatches.status, "draft"),
              ),
            )
            .limit(1);
          if (draftDespatch) {
            throw new ApiError(
              409,
              "location_has_draft_despatches",
              `${draftDespatch.reference} still picks from ${location.name}; change or void that draft before moving this location to another facility`,
            );
          }
        }
        await tx
          .update(stockLocations)
          .set({ facilityId, facilityDefaulted: false })
          .where(eq(stockLocations.id, id));
        if (location.facilityId !== facilityId) {
          await recordChanges(
            tx,
            workspace.id,
            c.var.user.id,
            [location.facilityId, facilityId].map((site) => ({
              entity: "facility_scope",
              entityId: site,
              action: "upsert",
              facilityId: site,
              data: { reason: "reassigned" },
            })),
          );
        }
      });
      return c.json({ id, facilityId });
    },
  )
  .put(
    "/facilities/assignments/production/:id",
    forbidTokens,
    reportAccess,
    requireAdmin,
    validate("param", idParam),
    validate("json", assignmentInput),
    async (c) => {
      assertModule(c, "production", "manage");
      const { db, workspace } = c.var;
      const { id } = c.req.valid("param");
      const { facilityId } = c.req.valid("json");
      if (!facilityId) throw badRequest("Choose a facility for the production line");
      await db.transaction(async (tx) => {
        await lockWorkspaceLog(tx, workspace.id);
        const facility = await getVisibleFacility(tx, workspace.id, c.var.facilities, facilityId);
        if (facility.status !== "active") throw badRequest("Choose an active facility");
        const [line] = await tx
          .select()
          .from(productionLines)
          .where(
            and(
              eq(productionLines.workspaceId, workspace.id),
              eq(productionLines.id, id),
              isNull(productionLines.deletedAt),
            ),
          );
        if (!line) throw notFound("Production line");
        if (line.facilityId !== facilityId) {
          await refuseLineMoveWithCards(tx, workspace.id, id);
          const [shift] = await tx
            .select({ id: workforceShifts.id })
            .from(workforceShifts)
            .where(and(eq(workforceShifts.workspaceId, workspace.id), eq(workforceShifts.lineId, id)))
            .limit(1);
          if (shift) throw badRequest("Unlink the production line from its shifts before moving it");
        }
        // The line's batches follow it (a database trigger), and their records follow them.
        await tx
          .update(productionLines)
          .set({ facilityId, facilityDefaulted: false })
          .where(eq(productionLines.id, id));
        if (line.facilityId !== facilityId) {
          await recordChanges(
            tx,
            workspace.id,
            c.var.user.id,
            [line.facilityId, facilityId].map((site) => ({
              entity: "facility_scope",
              entityId: site,
              action: "upsert",
              facilityId: site,
              data: { reason: "reassigned" },
            })),
          );
        }
      });
      return c.json({ id, facilityId });
    },
  )
  .get(
    "/facilities/:scope/stock",
    forbidTokens,
    reportAccess,
    validate("param", scopeParam),
    validate("query", reportQuery),
    async (c) => {
      assertModule(c, "stock", "read");
      const facilityId = await reportFacility(c, c.req.valid("param").scope);
      const { offset } = c.req.valid("query");
      return c.json(
        await facilityStockReport(c.var.db, c.var.workspace.id, c.var.facilities, facilityId, offset),
      );
    },
  )
  .get(
    "/facilities/:scope/production",
    forbidTokens,
    reportAccess,
    validate("param", scopeParam),
    validate("query", planQuery),
    async (c) => {
      assertModule(c, "production", "read");
      const facilityId = await reportFacility(c, c.req.valid("param").scope);
      const { from = todayIn(c), to = addDays(from, 13), offset } = c.req.valid("query");
      const days = daysBetween(from, to);
      if (!reportDate.safeParse(to).success || days < 0 || days > 89)
        throw badRequest("Choose a production date range of up to 90 days");
      return c.json(
        await facilityProductionReport(
          c.var.db,
          c.var.workspace.id,
          c.var.facilities,
          facilityId,
          from,
          to,
          offset,
        ),
      );
    },
  )
  .get("/facilities/:id", validate("param", idParam), async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(await findFacility(c, c.req.valid("param").id));
  })
  .patch(
    "/facilities/:id",
    requireAdmin,
    validate("param", idParam),
    validate("json", facilityUpdateSchema),
    async (c) =>
      c.json(
        await updateFacility(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
        ),
      ),
  );
