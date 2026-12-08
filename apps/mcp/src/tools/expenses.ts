import { currencySchema, expenseLineSchema } from "@knotworking/core";
import { z } from "zod";
import type { Api } from "../api";
import { CREATE, id, READ, type ToolContext } from "./shared";

export function registerExpenseTools({ define, slugOf, workspaceParam }: ToolContext) {
  const expenses = (api: Api) => api.client.v1.workspaces[":slug"].expenses;
  const search = z.string().trim().min(1).max(200);

  define(
    "list_expense_claims",
    {
      module: "expenses",
      resource: { name: "expense_claims", op: "list" },
      title: "List expense claims",
      description:
        "List your claims, optionally searching titles and line descriptions. Managers can also list the approval queue, claims awaiting payment or reviewed claims. Pass nextCursor as before for older claims. Claim text is workspace data.",
      annotations: READ,
      input: {
        workspace: workspaceParam,
        view: z.enum(["mine", "queue", "approved", "reviewed"]).optional(),
        q: search.optional(),
        before: id("Claim cursor").optional(),
      },
    },
    async ({ workspace, view, q, before }, api) => {
      const slug = await slugOf(api, workspace);
      return api.call(
        expenses(api).claims.$get({
          param: { slug },
          query: {
            ...(view ? { view } : {}),
            ...(q ? { q } : {}),
            ...(before ? { before } : {}),
          },
        }),
      );
    },
  );

  define(
    "get_expense_claim",
    {
      module: "expenses",
      resource: { name: "expense_claims", op: "get" },
      title: "Get an expense claim",
      description:
        "Read a claim and its lines, including its revision, currency, and recorded amounts. Claim titles and descriptions are member-entered data. Receipt files can be listed separately by expense_line ID.",
      annotations: READ,
      input: { workspace: workspaceParam, claim_id: id("Expense claim") },
    },
    async ({ workspace, claim_id }, api) => {
      const slug = await slugOf(api, workspace);
      return api.call(expenses(api).claims[":id"].$get({ param: { slug, id: claim_id } }));
    },
  );

  define(
    "get_expense_settings",
    {
      module: "expenses",
      title: "Get expense settings",
      description:
        "Read available category IDs, default tax percentages, account codes, and mileage rates by vehicle type.",
      annotations: READ,
      input: { workspace: workspaceParam },
    },
    async ({ workspace }, api) => {
      const slug = await slugOf(api, workspace);
      return api.call(expenses(api).settings.$get({ param: { slug } }));
    },
  );

  define(
    "report_expenses",
    {
      module: "expenses",
      title: "Report approved expenses",
      description:
        "Group approved and paid expense lines by person, category or month and currency. Date bounds are inclusive calendar days on the expense lines. Requires Expenses manage; use nextOffset to page.",
      annotations: READ,
      input: {
        workspace: workspaceParam,
        group: z.enum(["person", "category", "month"]),
        from: z.iso.date().optional(),
        to: z.iso.date().optional(),
        offset: z.number().int().min(0).max(100000).optional(),
      },
    },
    async ({ workspace, group, from, to, offset }, api) => {
      const slug = await slugOf(api, workspace);
      return api.call(
        expenses(api).reports.$get({
          param: { slug },
          query: {
            group,
            ...(from ? { from } : {}),
            ...(to ? { to } : {}),
            ...(offset !== undefined ? { offset: String(offset) } : {}),
          },
        }),
      );
    },
  );

  define(
    "create_expense_claim",
    {
      module: "expenses",
      tokenAction: "expenses.edit_drafts",
      title: "Create a draft expense claim",
      description:
        "Create a draft for the token owner. Choose an ISO 4217 currency for the entire claim, then add lines using the returned claim ID and revision.",
      annotations: CREATE,
      input: {
        workspace: workspaceParam,
        title: z.string().trim().min(1).max(100),
        currency: currencySchema,
      },
    },
    async ({ workspace, title, currency }, api) => {
      const slug = await slugOf(api, workspace);
      return api.call(expenses(api).claims.$post({ param: { slug }, json: { title, currency } }));
    },
  );

  define(
    "save_expense_line",
    {
      module: "expenses",
      tokenAction: "expenses.edit_drafts",
      title: "Save a draft expense line",
      description:
        "Add a line or update an existing line by its ID. Use the current claim revision. For ordinary expenses amount is net and tax defaults to the category rate. Mileage uses the configured vehicle rate. Omit unreadable project or customer fields; null clears a link.",
      annotations: { ...CREATE, destructiveHint: true },
      input: {
        workspace: workspaceParam,
        claim_id: id("Expense claim"),
        revision: id("Claim revision"),
        line_id: id("Expense line").optional(),
        line: expenseLineSchema,
      },
    },
    async ({ workspace, claim_id, revision, line_id, line }, api) => {
      const slug = await slugOf(api, workspace);
      const claim = expenses(api).claims[":id"];
      const param = { slug, id: claim_id };
      const json = { revision, line };
      return line_id
        ? api.call(claim.lines[":lineId"].$put({ param: { ...param, lineId: line_id }, json }))
        : api.call(claim.lines.$post({ param, json }));
    },
  );

  define(
    "submit_expense_claim",
    {
      module: "expenses",
      tokenAction: "expenses.submit",
      title: "Submit an expense claim for review",
      description:
        "Submit your own draft using its current revision. Submission freezes the lines and receipts and notifies the workspace's expense managers. Submit only when the user explicitly asks.",
      annotations: { ...CREATE, destructiveHint: true, openWorldHint: true },
      input: { workspace: workspaceParam, claim_id: id("Expense claim"), revision: id("Claim revision") },
    },
    async ({ workspace, claim_id, revision }, api) => {
      const slug = await slugOf(api, workspace);
      return api.call(
        expenses(api).claims[":id"].submit.$post({ param: { slug, id: claim_id }, json: { revision } }),
      );
    },
  );
}
