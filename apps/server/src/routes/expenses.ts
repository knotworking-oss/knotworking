import {
  expenseClaimCreateSchema,
  expenseClaimListSchema,
  expenseClaimParamSchema,
  expenseClaimPaySchema,
  expenseClaimReviewSchema,
  expenseClaimUpdateSchema,
  expenseLineWriteSchema,
  expensePreparePostingSchema,
  expenseReportSchema,
  expenseRevisionSchema,
  expenseSettingsUpdateSchema,
  hasModuleLevel,
} from "@knotworking/core";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { prepareExpensePosting } from "../accounting/expenses";
import type { WorkspaceEnv } from "../env";
import { forbidTokens } from "../middleware/auth";
import { assertModule, hideUnreadableLinks, requireModuleLevel } from "../middleware/modules";
import { requireAdmin } from "../middleware/roles";
import { personOrToken } from "../middleware/token-actions";
import { todayIn } from "../middleware/workspace";
import {
  createExpenseClaim,
  expenseReport,
  getExpenseClaim,
  listExpenseClaims,
  payExpenseClaim,
  readExpenseSettings,
  removeExpenseLine,
  renameExpenseClaim,
  reviewExpenseClaim,
  saveExpenseLine,
  saveExpenseSettings,
  submitExpenseClaim,
} from "../services/expenses";
import { emailNotifier } from "../services/notifications";
import { validate } from "../validate";

const lineIds = expenseClaimParamSchema.extend({ lineId: z.uuid().toLowerCase() });
const manage = requireModuleLevel("expenses", "manage");
const edit = personOrToken("expenses.edit_drafts");
const submit = personOrToken("expenses.submit");
const viewerOf = (c: Context<WorkspaceEnv>) => ({
  id: c.var.user.id,
  canManage: hasModuleLevel(c.var.workspace.modules.expenses, "manage"),
});
const links = { projectId: "tasks", customerId: "customers" } as const;

function assertLineLinks(
  c: Context<WorkspaceEnv>,
  line: { projectId?: string | null; customerId?: string | null },
) {
  if (line.projectId !== undefined) assertModule(c, "tasks", "read");
  if (line.customerId !== undefined) assertModule(c, "customers", "read");
}

export const expenseRoutes = new Hono<WorkspaceEnv>()
  .get("/expenses/settings", async (c) => c.json(await readExpenseSettings(c.var.db, c.var.workspace.id)))
  .put(
    "/expenses/settings",
    forbidTokens,
    manage,
    validate("json", expenseSettingsUpdateSchema),
    async (c) => {
      const { revision, settings } = c.req.valid("json");
      return c.json(
        await saveExpenseSettings(c.var.db, c.var.workspace.id, c.var.user.id, revision, settings),
      );
    },
  )
  .get("/expenses/reports", manage, validate("query", expenseReportSchema), async (c) =>
    c.json(await expenseReport(c.var.db, c.var.workspace.id, c.req.valid("query"))),
  )
  .get("/expenses/claims", validate("query", expenseClaimListSchema), async (c) => {
    const query = c.req.valid("query");
    if (query.view !== "mine") assertModule(c, "expenses", "manage");
    return c.json(await listExpenseClaims(c.var.db, c.var.workspace.id, viewerOf(c), query));
  })
  .post("/expenses/claims", edit, validate("json", expenseClaimCreateSchema), async (c) =>
    c.json(await createExpenseClaim(c.var.db, c.var.workspace.id, c.var.user.id, c.req.valid("json")), 201),
  )
  .get("/expenses/claims/:id", validate("param", expenseClaimParamSchema), async (c) => {
    const result = await c.var.db.transaction(
      (tx) => getExpenseClaim(tx, c.var.workspace.id, viewerOf(c), c.req.valid("param").id),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    return c.json(hideUnreadableLinks(c, result, links));
  })
  .patch(
    "/expenses/claims/:id",
    edit,
    validate("param", expenseClaimParamSchema),
    validate("json", expenseClaimUpdateSchema),
    async (c) => {
      const { revision, title } = c.req.valid("json");
      return c.json(
        await renameExpenseClaim(
          c.var.db,
          c.var.workspace.id,
          viewerOf(c),
          c.req.valid("param").id,
          revision,
          title,
        ),
      );
    },
  )
  .post(
    "/expenses/claims/:id/lines",
    edit,
    validate("param", expenseClaimParamSchema),
    validate("json", expenseLineWriteSchema),
    async (c) => {
      const { revision, line } = c.req.valid("json");
      assertLineLinks(c, line);
      return c.json(
        await saveExpenseLine(
          c.var.db,
          c.var.workspace.id,
          viewerOf(c),
          c.req.valid("param").id,
          revision,
          line,
        ),
        201,
      );
    },
  )
  .put(
    "/expenses/claims/:id/lines/:lineId",
    edit,
    validate("param", lineIds),
    validate("json", expenseLineWriteSchema),
    async (c) => {
      const { revision, line } = c.req.valid("json");
      const { id, lineId } = c.req.valid("param");
      assertLineLinks(c, line);
      const result = await saveExpenseLine(
        c.var.db,
        c.var.workspace.id,
        viewerOf(c),
        id,
        revision,
        line,
        lineId,
      );
      return c.json(hideUnreadableLinks(c, result, links));
    },
  )
  .delete(
    "/expenses/claims/:id/lines/:lineId",
    edit,
    validate("param", lineIds),
    validate("query", expenseRevisionSchema),
    async (c) => {
      const { id, lineId } = c.req.valid("param");
      return c.json(
        await removeExpenseLine(
          c.var.db,
          c.var.workspace.id,
          viewerOf(c),
          id,
          c.req.valid("query").revision,
          lineId,
        ),
      );
    },
  )
  .post(
    "/expenses/claims/:id/submit",
    submit,
    validate("param", expenseClaimParamSchema),
    validate("json", expenseRevisionSchema),
    async (c) =>
      c.json(
        await submitExpenseClaim(
          c.var.db,
          c.var.workspace.id,
          viewerOf(c),
          c.req.valid("param").id,
          c.req.valid("json").revision,
          emailNotifier(c.var),
        ),
      ),
  )
  .post(
    "/expenses/claims/:id/review",
    forbidTokens,
    manage,
    validate("param", expenseClaimParamSchema),
    validate("json", expenseClaimReviewSchema),
    async (c) =>
      c.json(
        await reviewExpenseClaim(
          c.var.db,
          c.var.workspace.id,
          viewerOf(c),
          c.req.valid("param").id,
          c.req.valid("json"),
          todayIn(c),
          emailNotifier(c.var),
        ),
      ),
  )
  .post(
    "/expenses/claims/:id/pay",
    forbidTokens,
    manage,
    validate("param", expenseClaimParamSchema),
    validate("json", expenseClaimPaySchema),
    async (c) => {
      const { revision, paymentReference } = c.req.valid("json");
      return c.json(
        await payExpenseClaim(
          c.var.db,
          c.var.workspace.id,
          viewerOf(c),
          c.req.valid("param").id,
          revision,
          paymentReference,
        ),
      );
    },
  )
  .post(
    "/expenses/claims/:id/accounting",
    forbidTokens,
    manage,
    requireAdmin,
    validate("param", expenseClaimParamSchema),
    validate("json", expensePreparePostingSchema),
    async (c) => {
      assertModule(c, "accounting", "manage");
      return c.json(
        await prepareExpensePosting(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
        ),
      );
    },
  );
