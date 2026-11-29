import { addDays, daysBetween, hasModuleLevel } from "@knotworking/core";
import {
  facilities,
  facilityProductionLines,
  facilityStockLocations,
  facilityViewGrants,
  productionLines,
  stockLocations,
  workspaceMembers,
} from "@knotworking/db";
import { and, eq, isNull } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { WorkspaceEnv } from "../env";
import { ApiError, badRequest, notFound } from "../errors";
import { forbidTokens } from "../middleware/auth";
import { assertModule, canRead } from "../middleware/modules";
import { requireAdmin } from "../middleware/roles";
import { todayIn } from "../middleware/workspace";
import {
  facilityFields,
  facilityLines,
  facilityLocations,
  facilityProductionReport,
  facilityScope,
  facilityStockReport,
} from "../services/facilities";
import { isAdmin } from "../services/members";
import { validate } from "../validate";

const idParam = z.object({ id: z.uuid() });
const scopeParam = z.object({ scope: z.union([z.literal("all"), z.uuid()]) });
const grantParam = idParam.extend({ userId: z.uuid() });
const siteInput = z.object({
  code: z
    .string()
    .trim()
    .min(1)
    .max(24)
    .regex(/^[a-z0-9][a-z0-9-]*$/i)
    .toUpperCase(),
  name: z.string().trim().min(1).max(120),
});
const assignmentInput = z.object({ facilityId: z.uuid().nullable() });
const reportQuery = z.object({ offset: z.coerce.number().int().min(0).max(2_000_000_000).default(0) });
const reportDate = z.iso.date().refine((date) => !date.startsWith("0000"), "Choose a year from 0001 to 9999");
const planQuery = reportQuery.extend({ from: reportDate.optional(), to: reportDate.optional() });

const viewer = (c: Context<WorkspaceEnv>) => (isAdmin(c.var.workspace.role) ? undefined : c.var.user.id);
const duplicate = () => new ApiError(409, "duplicate_facility_code", "A facility already uses that code");

async function findFacility(c: Context<WorkspaceEnv>, id: string) {
  const { db, workspace } = c.var;
  const [site] = await db
    .select(facilityFields)
    .from(facilities)
    .where(facilityScope(db, workspace.id, viewer(c), id));
  if (!site) throw notFound("Facility");
  return site;
}

async function reportFacility(c: Context<WorkspaceEnv>, scope: string) {
  if (scope !== "all") return (await findFacility(c, scope)).id;
  if (!isAdmin(c.var.workspace.role)) throw notFound("Facility report");
  return undefined;
}

export const facilityRoutes = new Hono<WorkspaceEnv>()
  .use("/facilities/*", forbidTokens, async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    if (!canRead(c, "stock") && !canRead(c, "production")) throw notFound("Facilities");
    await next();
  })
  .get("/facilities", async (c) => {
    const { db, workspace } = c.var;
    const sites = await db
      .select(facilityFields)
      .from(facilities)
      .where(facilityScope(db, workspace.id, viewer(c)))
      .orderBy(facilities.code);
    return c.json({
      facilities: sites,
      canManage: isAdmin(workspace.role),
      stock: canRead(c, "stock"),
      production: canRead(c, "production"),
    });
  })
  .post("/facilities", requireAdmin, validate("json", siteInput), async (c) => {
    const { db, workspace } = c.var;
    const [site] = await db
      .insert(facilities)
      .values({ ...c.req.valid("json"), workspaceId: workspace.id })
      .onConflictDoNothing({ target: [facilities.workspaceId, facilities.code] })
      .returning(facilityFields);
    if (!site) throw duplicate();
    return c.json(site, 201);
  })
  .patch(
    "/facilities/:id",
    requireAdmin,
    validate("param", idParam),
    validate("json", siteInput),
    async (c) => {
      const { db, workspace } = c.var;
      const { id } = c.req.valid("param");
      const input = c.req.valid("json");
      // Serialize competing renames with create through the unique index.
      try {
        const [site] = await db
          .update(facilities)
          .set(input)
          .where(and(eq(facilities.workspaceId, workspace.id), eq(facilities.id, id)))
          .returning(facilityFields);
        if (!site) throw notFound("Facility");
        return c.json(site);
      } catch (error) {
        const cause = error instanceof Error ? error.cause : undefined;
        if (typeof cause === "object" && cause && "code" in cause && cause.code === "23505")
          throw duplicate();
        throw error;
      }
    },
  )
  .get("/facilities/assignments", requireAdmin, async (c) => {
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
    requireAdmin,
    validate("param", idParam),
    validate("json", assignmentInput),
    async (c) => {
      assertModule(c, "stock", "manage");
      const { db, workspace } = c.var;
      const { id } = c.req.valid("param");
      const { facilityId } = c.req.valid("json");
      if (facilityId) await findFacility(c, facilityId);
      const [location] = await db
        .select({ id: stockLocations.id })
        .from(stockLocations)
        .where(
          and(
            eq(stockLocations.id, id),
            eq(stockLocations.workspaceId, workspace.id),
            isNull(stockLocations.deletedAt),
          ),
        );
      if (!location) throw notFound("Stock location");
      if (facilityId) {
        await db
          .insert(facilityStockLocations)
          .values({ locationId: id, facilityId })
          .onConflictDoUpdate({ target: facilityStockLocations.locationId, set: { facilityId } });
      } else {
        await db.delete(facilityStockLocations).where(eq(facilityStockLocations.locationId, id));
      }
      return c.json({ id, facilityId });
    },
  )
  .put(
    "/facilities/assignments/production/:id",
    requireAdmin,
    validate("param", idParam),
    validate("json", assignmentInput),
    async (c) => {
      assertModule(c, "production", "manage");
      const { db, workspace } = c.var;
      const { id } = c.req.valid("param");
      const { facilityId } = c.req.valid("json");
      if (facilityId) await findFacility(c, facilityId);
      const [line] = await db
        .select({ id: productionLines.id })
        .from(productionLines)
        .where(
          and(
            eq(productionLines.id, id),
            eq(productionLines.workspaceId, workspace.id),
            isNull(productionLines.deletedAt),
          ),
        );
      if (!line) throw notFound("Production line");
      if (facilityId) {
        await db
          .insert(facilityProductionLines)
          .values({ lineId: id, facilityId })
          .onConflictDoUpdate({ target: facilityProductionLines.lineId, set: { facilityId } });
      } else {
        await db.delete(facilityProductionLines).where(eq(facilityProductionLines.lineId, id));
      }
      return c.json({ id, facilityId });
    },
  )
  .get("/facilities/:id/access", requireAdmin, validate("param", idParam), async (c) => {
    const { db, workspace } = c.var;
    const { id } = await findFacility(c, c.req.valid("param").id);
    const grants = await db
      .select({ userId: workspaceMembers.userId })
      .from(facilityViewGrants)
      .innerJoin(workspaceMembers, eq(workspaceMembers.id, facilityViewGrants.memberId))
      .where(and(eq(facilityViewGrants.facilityId, id), eq(workspaceMembers.workspaceId, workspace.id)));
    return c.json({ grants });
  })
  .put(
    "/facilities/:id/access/:userId",
    requireAdmin,
    validate("param", grantParam),
    validate("json", z.object({ allowed: z.boolean() })),
    async (c) => {
      const { db, workspace } = c.var;
      const { id, userId } = c.req.valid("param");
      const { allowed } = c.req.valid("json");
      await findFacility(c, id);
      const [member] = await db
        .select({ id: workspaceMembers.id })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspace.id),
            eq(workspaceMembers.userId, userId),
            allowed ? isNull(workspaceMembers.deletedAt) : undefined,
          ),
        );
      if (!member) throw notFound("Workspace member");
      if (allowed) {
        await db
          .insert(facilityViewGrants)
          .values({ facilityId: id, memberId: member.id })
          .onConflictDoNothing();
      } else {
        await db
          .delete(facilityViewGrants)
          .where(and(eq(facilityViewGrants.facilityId, id), eq(facilityViewGrants.memberId, member.id)));
      }
      return c.json({ allowed });
    },
  )
  .get(
    "/facilities/:scope/stock",
    validate("param", scopeParam),
    validate("query", reportQuery),
    async (c) => {
      assertModule(c, "stock", "read");
      const facilityId = await reportFacility(c, c.req.valid("param").scope);
      const { offset } = c.req.valid("query");
      return c.json(await facilityStockReport(c.var.db, c.var.workspace.id, viewer(c), facilityId, offset));
    },
  )
  .get(
    "/facilities/:scope/production",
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
        await facilityProductionReport(c.var.db, c.var.workspace.id, viewer(c), facilityId, from, to, offset),
      );
    },
  );
