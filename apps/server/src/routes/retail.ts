import {
  retailApplySchema,
  retailInputSchema,
  retailReasonSchema,
  type RetailInput,
  type RetailKind,
} from "@knotworking/core";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { WorkspaceEnv } from "../env";
import { badRequest } from "../errors";
import { forbidTokens } from "../middleware/auth";
import { assertModule, canRead, requireModuleLevel } from "../middleware/modules";
import {
  applyRetail,
  previewRetail,
  retailDeductsStock,
  retailHistory,
  retailResponse,
  reverseRetail,
} from "../services/retail";
import { validate } from "../validate";

const scopeFor = (c: Context<WorkspaceEnv>) => ({
  id: c.var.workspace.id,
  currency: c.var.workspace.currency,
  access: c.var.facilities,
  stockEnabled: c.var.activeModules.includes("stock"),
});

function checkInput(c: Context<WorkspaceEnv>, kind: RetailKind, input: RetailInput) {
  if (kind !== input.kind) throw badRequest("The record type does not match this route");
  const scope = scopeFor(c);
  if (retailDeductsStock(input, scope.stockEnabled))
    assertModule(c, "stock", kind === "count" ? "manage" : "write");
  else if (input.locationId) assertModule(c, "stock", "read");
  return scope;
}

function retailRoutes(kind: RetailKind) {
  const moduleId = kind === "count" ? "stock" : kind;
  return new Hono<WorkspaceEnv>()
    .get(
      "/",
      validate("query", z.object({ offset: z.coerce.number().int().min(0).max(1_000_000).default(0) })),
      async (c) => {
        const { offset } = c.req.valid("query");
        const records = await retailHistory(c.var.db, { scope: scopeFor(c), kind }, offset);
        return c.json({
          records: records.slice(0, 25).map(({ actorName, reversedByName, ...record }) => ({
            ...retailResponse(record, canRead(c, "stock")),
            actorName,
            reversedByName,
          })),
          stockEnabled: scopeFor(c).stockEnabled,
          nextOffset: records.length > 25 ? offset + 25 : null,
        });
      },
    )
    .post("/preview", validate("json", retailInputSchema), async (c) => {
      const input = c.req.valid("json");
      return c.json(await previewRetail(c.var.db, checkInput(c, kind, input), input));
    })
    .post("/apply", forbidTokens, validate("json", retailApplySchema), async (c) => {
      const { input, commandId, review } = c.req.valid("json");
      const record = await applyRetail(
        c.var.db,
        checkInput(c, kind, input),
        c.var.user.id,
        input,
        commandId,
        review,
      );
      return c.json(retailResponse(record, canRead(c, "stock")), 201);
    })
    .post(
      "/:id/reverse",
      forbidTokens,
      requireModuleLevel(moduleId, "manage"),
      validate("param", z.object({ id: z.uuid() })),
      validate("json", z.object({ reason: retailReasonSchema })),
      async (c) => {
        const record = await reverseRetail(
          c.var.db,
          { scope: scopeFor(c), kind },
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json").reason,
          () => assertModule(c, "stock", "manage"),
        );
        return c.json(retailResponse(record, canRead(c, "stock")));
      },
    );
}

export const retailWorkspaceRoutes = new Hono<WorkspaceEnv>()
  .route("/waste", retailRoutes("waste"))
  .route("/pos-import", retailRoutes("pos_import"))
  .route("/stock/retail-counts", retailRoutes("count"));
