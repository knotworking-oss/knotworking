import { newId, type AccountingPosting } from "@knotworking/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dispatchQueuedPostings } from "./accounting/dispatcher";
import { createAccountingAdapterRegistry } from "./accounting/registry";
import { APP_URL, makeApp, signIn, type TestCtx } from "./test-utils";

const base = "/v1/workspaces/acme";
const categoryId = newId();
const travel = { id: categoryId, name: "Travel", taxRate: "20", accountCode: "travel" };
const mileage = { vehicle: "Car", unit: "mi", rate: "0.455", currency: "GBP" };
const expense = {
  kind: "expense",
  date: "2026-10-16",
  categoryId,
  amount: "12.37",
  description: "Granite rail fare",
} as const;

describe("Expenses", () => {
  let ctx: TestCtx;
  let owner: string;
  let claimant: string;
  let other: string;
  let settingsRevision: string;
  const externalId = newId();
  const received: AccountingPosting[] = [];
  const adapters = createAccountingAdapterRegistry({
    demo_ledger: ({ provider, connectionId, companyId }) => ({
      provider,
      connectionId,
      companyId,
      capabilities: { postingKinds: ["expense_claim"], currencies: ["GBP"] },
      async post({ document, postingKey }) {
        received.push(document);
        const { net, tax, gross, currency } = document;
        return {
          outcome: "posted",
          receipt: { provider, connectionId, companyId, postingKey, externalId, net, tax, gross, currency },
        };
      },
    }),
  });
  function call(path: string, cookie = owner, method = "GET", json?: unknown) {
    return ctx.req(base + path, { cookie, method, json });
  }
  function upload(lineId: string, cookie = claimant, replacementId?: string) {
    const form = new FormData();
    if (!replacementId) {
      form.append("entityType", "expense_line");
      form.append("entityId", lineId);
    }
    form.append("file", new File(["Receipt for test"], "rail.txt", { type: "text/plain" }));
    return ctx.app.request(`${base}/attachments${replacementId ? `/${replacementId}/replace` : ""}`, {
      headers: { origin: APP_URL, cookie },
      method: "POST",
      body: form,
    });
  }
  async function ok(input: Response | Promise<Response>, status = 200): Promise<any> {
    const res = await input;
    const body = (await res.json()) as any;
    expect(res.status, JSON.stringify(body)).toBe(status);
    return body;
  }
  async function draft(cookie = claimant, title = "Site visit", currency = "GBP") {
    return ok(call("/expenses/claims", cookie, "POST", { title, currency }), 201);
  }
  const path = (id: string) => `/expenses/claims/${id}`;

  beforeAll(async () => {
    ctx = await makeApp({
      seed: true,
      activeModules: ["expenses", "accounting"],
      accountingAdapters: adapters,
    });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    claimant = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    other = (await signIn(ctx, "priya@knotworking.dev")).cookie;
    const result = await ok(
      call("/expenses/settings", owner, "PUT", {
        revision: null,
        settings: { categories: [travel], mileageRates: [mileage] },
      }),
    );
    settingsRevision = result.revision;
  }, 120_000);
  afterAll(() => ctx?.handle.close());

  it("keeps claims, receipts, sync and search scoped to the claimant and current reviewers", async () => {
    const { cursor } = await ok(call("/bootstrap", other));
    const original = await draft();
    const id = original.id;
    const { claim, line } = await ok(
      call(`${path(id)}/lines`, claimant, "POST", {
        revision: original.revision,
        line: expense,
      }),
      201,
    );
    const receipt = await ok(upload(line.id), 201);
    const files = `/attachments?entityType=expense_line&entityId=${line.id}`;
    const query = "/search?scope=expenses&q=Granite";
    expect((await call(path(id), owner)).status).toBe(404);
    expect((await call(files, owner)).status).toBe(404);
    expect((await call(`/attachments/${receipt.id}/content`, other)).status).toBe(404);
    expect((await call(`/attachments/${receipt.id}/link`, other)).status).toBe(404);
    expect((await upload(line.id, other)).status).toBe(404);
    expect((await ok(call(query, claimant))).expenseClaims).toMatchObject([{ id }]);
    expect((await ok(call(query, owner))).expenseClaims ?? []).toEqual([]);
    expect((await ok(call(query, other))).expenseClaims ?? []).toEqual([]);
    expect((await ok(call(`/sync?after=${cursor}`, owner))).changes).not.toContainEqual(
      expect.objectContaining({ entityId: id }),
    );
    expect((await ok(call(`/sync?after=${cursor}`, claimant))).changes).toContainEqual(
      expect.objectContaining({
        entity: "expense_claim",
        entityId: id,
        data: { claimantId: claim.claimantId, status: "draft" },
      }),
    );

    const submitted = await ok(call(`${path(id)}/submit`, claimant, "POST", { revision: claim.revision }));
    expect(submitted.status).toBe("submitted");
    expect((await ok(call("/expenses/claims?view=queue"))).claims.map((c: { id: string }) => c.id)).toContain(
      id,
    );
    expect((await call("/expenses/claims?view=queue", other)).status).toBe(403);
    expect((await ok(call(query, owner))).expenseClaims).toMatchObject([{ id }]);
    expect((await ok(call(files, owner))).locked).toBe(true);
    const link = await ok(call(`/attachments/${receipt.id}/link`, owner));
    expect((await ctx.req(new URL(link.url).pathname.replace(/^\/api/, ""))).status).toBe(200);
    expect((await upload(line.id)).status).toBe(409);
    expect((await call(`/attachments/${receipt.id}`, claimant, "DELETE")).status).toBe(409);
    expect((await upload(line.id, owner, receipt.id)).status).toBe(409);
    expect((await ok(call(`/sync?after=${cursor}`, owner))).changes).toContainEqual(
      expect.objectContaining({
        entity: "expense_claim",
        entityId: id,
        data: { claimantId: claim.claimantId, status: "submitted" },
      }),
    );
    const unrelated = JSON.stringify((await ok(call(`/sync?after=${cursor}`, other))).changes);
    expect(unrelated).not.toContain(id);
    expect(unrelated).not.toContain(receipt.id);
    expect(
      (
        await call(`${path(id)}/review`, claimant, "POST", {
          revision: submitted.revision,
          decision: "approved",
        })
      ).status,
    ).toBe(403);
    const rejected = await ok(
      call(`${path(id)}/review`, owner, "POST", {
        revision: submitted.revision,
        decision: "rejected",
        reason: "Already reimbursed",
      }),
    );
    expect(rejected).toMatchObject({ status: "rejected", rejectionReason: "Already reimbursed" });
    expect((await ok(call("/notifications", owner))).notifications).toContainEqual(
      expect.objectContaining({
        type: "expense_claim_submitted",
        data: { subjectId: id, title: claim.title },
      }),
    );
    expect((await ok(call("/notifications", claimant))).notifications).toContainEqual(
      expect.objectContaining({ type: "expense_claim_rejected" }),
    );
  });

  it("computes exact net and tax, keeps snapshots after a settings edit, and records payment", async () => {
    const original = await draft(claimant, "Mixed claim");
    const id = original.id;
    expect((await call(`${path(id)}/submit`, claimant, "POST", { revision: original.revision })).status).toBe(
      422,
    );
    expect(
      (
        await call(`${path(id)}/lines`, claimant, "POST", {
          revision: original.revision,
          line: { ...expense, projectId: newId() },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(`${path(id)}/lines`, claimant, "POST", {
          revision: original.revision,
          line: { ...expense, amount: "1.001" },
        })
      ).status,
    ).toBe(422);
    const first = await ok(
      call(`${path(id)}/lines`, claimant, "POST", { revision: original.revision, line: expense }),
      201,
    );
    expect(first.line).toMatchObject({ amount: "12.3700", tax: "2.4700" });
    const mileageLine = {
      kind: "mileage",
      date: expense.date,
      categoryId,
      description: "Drive to office",
      vehicle: "Car",
      distance: "12.5",
    };
    expect(
      (
        await call(`${path(id)}/lines`, claimant, "POST", {
          revision: original.revision,
          line: mileageLine,
        })
      ).status,
    ).toBe(409);
    const second = await ok(
      call(`${path(id)}/lines`, claimant, "POST", {
        revision: first.claim.revision,
        line: mileageLine,
      }),
      201,
    );
    expect(second.line).toMatchObject({ amount: "5.6900", tax: "1.1400", mileageRate: "0.4550" });
    const submitted = await ok(
      call(`${path(id)}/submit`, claimant, "POST", { revision: second.claim.revision }),
    );
    const approved = await ok(
      call(`${path(id)}/review`, owner, "POST", { revision: submitted.revision, decision: "approved" }),
    );
    const updated = await ok(
      call("/expenses/settings", owner, "PUT", {
        revision: settingsRevision,
        settings: {
          categories: [{ ...travel, name: "Other", taxRate: "0" }],
          mileageRates: [{ ...mileage, rate: "1" }],
        },
      }),
    );
    settingsRevision = updated.revision;
    expect((await ok(call(path(id), claimant))).lines[1]).toMatchObject({
      categoryName: "Travel",
      mileageRate: "0.4550",
    });
    const changed = await call(`${path(id)}/lines/${first.line.id}`, claimant, "PUT", {
      revision: approved.revision,
      line: { ...expense, amount: "5.00" },
    });
    expect(changed.status).toBe(409);
    for (const [group, label] of [
      ["person", "Marcus Chen"],
      ["category", "Travel"],
      ["month", "2026-10"],
    ]) {
      const report = await ok(call(`/expenses/reports?group=${group}&from=2026-10-16&to=2026-10-16`));
      expect(report.rows).toEqual([
        {
          key: expect.any(String),
          label,
          currency: "GBP",
          net: "18.0600",
          tax: "3.6100",
          gross: "21.6700",
          lines: 2,
        },
      ]);
    }
    expect((await call("/expenses/reports", claimant)).status).toBe(403);
    const pay = () =>
      call(`${path(id)}/pay`, owner, "POST", { revision: approved.revision, paymentReference: "BANK-451" });
    expect(await ok(pay())).toMatchObject({
      status: "paid",
      paymentReference: "BANK-451",
      reviewedBy: approved.reviewedBy,
    });
    expect((await pay()).status).toBe(409);
    expect(
      (await call(path(id), claimant, "PATCH", { revision: approved.revision, title: "Changed" })).status,
    ).toBe(409);
    expect((await ok(call("/notifications", claimant))).notifications).toContainEqual(
      expect.objectContaining({ type: "expense_claim_approved" }),
    );
  });

  it("refuses self-review and uses a reviewed, immutable accounting claim snapshot", async () => {
    const mine = await draft(owner, "Manager travel");
    const ownLine = await ok(
      call(`${path(mine.id)}/lines`, owner, "POST", { revision: mine.revision, line: expense }),
      201,
    );
    const submitted = await ok(
      call(`${path(mine.id)}/submit`, owner, "POST", { revision: ownLine.claim.revision }),
    );
    const review = (id: string, revision: string) =>
      call(`${path(id)}/review`, owner, "POST", { revision, decision: "approved" });
    expect((await ok(review(mine.id, submitted.revision), 403)).error.code).toBe("expense_self_review");

    const otherClaim = await draft();
    const id = otherClaim.id;
    const { line, claim } = await ok(
      call(`${path(id)}/lines`, claimant, "POST", {
        revision: otherClaim.revision,
        line: { ...expense, tax: "2.47" },
      }),
      201,
    );
    const forReview = await ok(call(`${path(id)}/submit`, claimant, "POST", { revision: claim.revision }));
    const approved = await ok(review(id, forReview.revision));
    const open = (provider: string) =>
      ok(
        call("/accounting/connections", owner, "POST", {
          commandId: newId(),
          provider,
          name: provider,
          companyId: newId(),
        }),
        201,
      );
    const conn = await open("demo_ledger");
    const prepare = (connectionId: string, connectionRevision: number, taxKeys = { [line.id]: "standard" }) =>
      call(`${path(id)}/accounting`, owner, "POST", {
        connectionId,
        connectionRevision,
        taxKeys,
        reason: "Reviewed by finance",
      });
    expect((await ok(prepare(conn.id, conn.revision), 409)).error.code).toBe("mapping_missing");
    const xero = await open("xero");
    expect((await ok(prepare(xero.id, xero.revision), 422)).error.code).toBe("provider_document_invalid");
    for (const [kind, localReference, externalReference] of [
      ["account", "travel", "6400"],
      ["tax", "standard", "T20"],
    ]) {
      const { connection } = await ok(call(`/accounting/connections/${conn.id}`));
      await ok(
        call(`/accounting/connections/${conn.id}/mappings`, owner, "PUT", {
          commandId: newId(),
          expectedRevision: connection.revision,
          kind,
          localReference,
          externalReference,
          enabled: true,
          reason: "Checked mapping",
        }),
      );
    }
    const { connection } = await ok(call(`/accounting/connections/${conn.id}`));
    expect((await prepare(conn.id, connection.revision, {})).status).toBe(400);
    const ready = await ok(prepare(conn.id, connection.revision));
    expect(await ok(prepare(conn.id, connection.revision))).toEqual(ready);
    expect(ready.state).toBe("queued");
    await ok(
      call(`${path(id)}/pay`, owner, "POST", { revision: approved.revision, paymentReference: "PAY-2" }),
    );
    expect(await ok(prepare(conn.id, connection.revision))).toEqual(ready);
    expect((await dispatchQueuedPostings(ctx.handle.db, adapters)).posted).toBe(1);
    expect(received).toEqual([
      expect.objectContaining({
        sourceId: id,
        claimantId: claim.claimantId,
        kind: "expense_claim",
        net: "12.37",
        tax: "2.47",
        gross: "14.84",
        lines: [
          {
            accountReference: "6400",
            taxReference: "T20",
            date: expense.date,
            description: expense.description,
            net: "12.37",
            tax: "2.47",
          },
        ],
      }),
    ]);
  });

  it("gates draft and submission token actions independently and keeps review person-only", async () => {
    const token = (
      await ok(
        ctx.req("/v1/me/api-tokens", {
          cookie: claimant,
          method: "POST",
          json: {
            name: "Expense test",
            scope: "write",
            modules: ["expenses"],
            tokenActions: ["expenses.edit_drafts"],
          },
        }),
        201,
      )
    ).token;
    const via = (path: string, json: unknown) =>
      ctx.req(base + path, {
        method: "POST",
        json,
        headers: { authorization: `Bearer ${token}` },
      });
    const input = { title: "Token draft", currency: "GBP" };
    expect((await ok(via("/expenses/claims", input), 403)).error.details.action).toBe("expenses.edit_drafts");
    await ok(call("/token-actions/expenses.edit_drafts", owner, "PUT", { enabled: true }));
    const draft = await ok(via("/expenses/claims", input), 201);
    const { claim } = await ok(
      via(`${path(draft.id)}/lines`, { revision: draft.revision, line: expense }),
      201,
    );
    await ok(call("/token-actions/expenses.submit", owner, "PUT", { enabled: true }));
    expect(
      (await ok(via(`${path(claim.id)}/submit`, { revision: claim.revision }), 403)).error.details.reason,
    ).toBe("token_allowlist");
    expect(
      (await ok(via(`${path(claim.id)}/review`, { revision: claim.revision, decision: "approved" }), 403))
        .error.code,
    ).toBe("token_not_allowed");
  });
});
