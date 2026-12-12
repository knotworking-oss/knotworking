import {
  kitchenChecksSchema,
  kitchenDateSchema,
  kitchenDayQuerySchema,
  kitchenProbeSchema,
  kitchenReviewSchema,
  menuDraftSchema,
  menuUpdateSchema,
} from "@knotworking/core";
import { Hono } from "hono";
import { z } from "zod";
import type { WorkspaceEnv } from "../env";
import { notFound } from "../errors";
import { forbidTokens } from "../middleware/auth";
import { requireModuleLevel } from "../middleware/modules";
import * as diary from "../services/kitchen-diary";
import * as menus from "../services/menus";
import { validate } from "../validate";

const day = z.object({ day: kitchenDateSchema });
const id = z.object({ id: z.uuid() });
const review = day.extend(id.shape);
const offset = z.object({ offset: z.coerce.number().int().min(0).max(1_000_000).default(0) });

export const foodserviceRoutes = new Hono<WorkspaceEnv>()
  .get("/food-diary", validate("query", kitchenDayQuerySchema), async (c) => {
    const { day, facilityId } = c.req.valid("query");
    return c.json(
      await diary.getKitchenDay(
        c.var.db,
        c.var.workspace.id,
        c.var.user.id,
        { access: c.var.facilities, facilityId },
        day,
      ),
    );
  })
  .put(
    "/food-diary/:day/checks",
    forbidTokens,
    validate("param", day),
    validate("json", kitchenChecksSchema),
    async (c) =>
      c.json(
        await diary.setKitchenChecks(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.var.facilities,
          c.req.valid("param").day,
          c.req.valid("json"),
        ),
      ),
  )
  .post(
    "/food-diary/:day/probes",
    forbidTokens,
    validate("param", day),
    validate("json", kitchenProbeSchema),
    async (c) =>
      c.json(
        await diary.recordKitchenProbe(
          c.var.db,
          c.var.workspace.id,
          c.var.user,
          c.var.facilities,
          c.req.valid("param").day,
          c.req.valid("json"),
        ),
        201,
      ),
  )
  .post(
    "/food-diary/:day/reviews",
    forbidTokens,
    requireModuleLevel("food_diary", "manage"),
    validate("param", day),
    validate("json", kitchenReviewSchema),
    async (c) =>
      c.json(
        await diary.reviewKitchenDay(
          c.var.db,
          c.var.workspace.id,
          c.var.user,
          c.var.facilities,
          c.req.valid("param").day,
          c.req.valid("json"),
        ),
        201,
      ),
  )
  .get("/food-diary/:day/reviews/:id", validate("param", review), async (c) => {
    const { day, id } = c.req.valid("param");
    const result = await diary.getKitchenReview(c.var.db, c.var.workspace.id, day, id, c.var.facilities);
    if (!result) throw notFound("Kitchen review");
    const { workspaceId: _workspace, ...record } = result;
    return c.json(record);
  })
  .get("/menus", validate("query", offset), async (c) =>
    c.json(
      await menus.listMenus(c.var.db, c.var.workspace.id, c.var.facilities, c.req.valid("query").offset),
    ),
  )
  .get(
    "/menus/sources",
    validate("query", z.object({ q: z.string().trim().max(160).default("") })),
    async (c) => c.json(await menus.menuSourceOptions(c.var.db, c.var.workspace.id, c.req.valid("query").q)),
  )
  .get("/menus/:id", validate("param", id), async (c) =>
    c.json(await menus.getMenu(c.var.db, c.var.workspace.id, c.var.facilities, c.req.valid("param").id)),
  )
  .post("/menus", validate("json", menuDraftSchema), async (c) =>
    c.json(await menus.saveMenu(c.var.db, c.var.workspace.id, c.var.facilities, c.req.valid("json")), 201),
  )
  .put("/menus/:id", validate("param", id), validate("json", menuUpdateSchema), async (c) => {
    const { revision, ...draft } = c.req.valid("json");
    return c.json(
      await menus.saveMenu(c.var.db, c.var.workspace.id, c.var.facilities, draft, {
        id: c.req.valid("param").id,
        revision,
      }),
    );
  });
