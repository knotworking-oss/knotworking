import {
  contractCreateSchema,
  contractListSchema,
  contractRenewSchema,
  contractTerminateSchema,
  contractUpdateSchema,
} from "@knotworking/core";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { WorkspaceEnv } from "../env";
import { todayIn } from "../middleware/workspace";
import { assertModule, canRead, requireModuleLevel } from "../middleware/modules";
import { personOrToken } from "../middleware/token-actions";
import {
  createContract,
  deleteContract,
  getContract,
  listContracts,
  renewContract,
  terminateContract,
  updateContract,
  type ContractLinks,
} from "../services/contracts";
import { validate } from "../validate";

const id = z.object({ id: z.uuid().toLowerCase() });
const manage = requireModuleLevel("contracts", "manage");
// Writes are off for API tokens until an owner or admin allows them (Settings → API access).
const edit = personOrToken("contracts.edit");
const lifecycle = personOrToken("contracts.manage");

/** The soft dependencies the caller can read: linked customers and suppliers resolve only then. */
const linksOf = (c: Context<WorkspaceEnv>): ContractLinks => ({
  customers: canRead(c, "customers"),
  suppliers: canRead(c, "items"),
});

/**
 * Linking (or unlinking) a customer or supplier needs read access to the module that owns it
 * (`404 module_inactive` when it is off), so a link a member can't see can't be changed by them.
 */
function assertPartyAccess(
  c: Context<WorkspaceEnv>,
  input: { customerId?: string | null; supplierId?: string | null },
) {
  if (input.customerId !== undefined) assertModule(c, "customers", "read");
  if (input.supplierId !== undefined) assertModule(c, "items", "read");
}

export const contractRoutes = new Hono<WorkspaceEnv>()
  .get("/contracts", validate("query", contractListSchema), async (c) => {
    const query = c.req.valid("query");
    // Filtering by a linked record is reading that module.
    assertPartyAccess(c, { customerId: query.customerId, supplierId: query.supplierId });
    return c.json(await listContracts(c.var.db, c.var.workspace.id, query, todayIn(c), linksOf(c)));
  })
  .post("/contracts", edit, validate("json", contractCreateSchema), async (c) => {
    const input = c.req.valid("json");
    // A new contract has no link to drop: only a named customer or supplier needs access.
    assertPartyAccess(c, {
      customerId: input.customerId ?? undefined,
      supplierId: input.supplierId ?? undefined,
    });
    return c.json(
      await createContract(
        c.var.db,
        c.var.workspace.id,
        c.var.user.id,
        c.var.activeModules,
        input,
        todayIn(c),
        linksOf(c),
      ),
      201,
    );
  })
  .get("/contracts/:id", validate("param", id), async (c) =>
    c.json(await getContract(c.var.db, c.var.workspace.id, c.req.valid("param").id, todayIn(c), linksOf(c))),
  )
  .patch("/contracts/:id", edit, validate("param", id), validate("json", contractUpdateSchema), async (c) => {
    const input = c.req.valid("json");
    assertPartyAccess(c, input);
    return c.json(
      await updateContract(
        c.var.db,
        c.var.workspace.id,
        c.var.user.id,
        c.var.activeModules,
        c.req.valid("param").id,
        input,
        todayIn(c),
        linksOf(c),
      ),
    );
  })
  .post(
    "/contracts/:id/renew",
    lifecycle,
    manage,
    validate("param", id),
    validate("json", contractRenewSchema),
    async (c) =>
      c.json(
        await renewContract(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
          todayIn(c),
          linksOf(c),
        ),
        201,
      ),
  )
  .post(
    "/contracts/:id/terminate",
    lifecycle,
    manage,
    validate("param", id),
    validate("json", contractTerminateSchema),
    async (c) =>
      c.json(
        await terminateContract(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
          todayIn(c),
          linksOf(c),
        ),
      ),
  )
  .delete("/contracts/:id", lifecycle, manage, validate("param", id), async (c) =>
    c.json(await deleteContract(c.var.db, c.var.workspace.id, c.var.user.id, c.req.valid("param").id)),
  );
