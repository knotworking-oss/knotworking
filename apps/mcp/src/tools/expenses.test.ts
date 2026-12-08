import { describe, expect, it } from "vitest";
import { connect } from "../testing/harness";

describe("Expenses tools", () => {
  it("reads claims and settings and hides writes by default", async () => {
    const { call, client, fake, close } = await connect({ modules: ["expenses"] });
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain("get_expense_claim");
      expect(names).not.toContain("submit_expense_claim");
      expect(names).not.toContain("create_expense_claim");
      expect((await call("list_expense_claims", { q: "site" })).data.claims).toMatchObject([
        { id: fake.expenses.claim.id },
      ]);
      expect((await call("get_expense_claim", { claim_id: fake.expenses.claim.id })).data.lines).toEqual([]);
      expect((await call("get_expense_settings", {})).data.settings.categories).toEqual([
        fake.expenses.category,
      ]);
    } finally {
      await close();
    }
  });

  it("writes a draft line and submits only with both actions enabled", async () => {
    const { call, fake, close } = await connect({
      modules: ["expenses"],
      enable: ["expenses.edit_drafts", "expenses.submit"],
    });
    try {
      const { data: draft } = await call("create_expense_claim", { title: "Train fare", currency: "GBP" });
      const line = {
        kind: "expense",
        date: "2026-12-01",
        categoryId: fake.expenses.category.id,
        description: "Rail ticket",
        amount: "26.50",
      };
      const saved = await call("save_expense_line", { claim_id: draft.id, revision: draft.revision, line });
      expect(saved.data.line).toMatchObject({ amount: "26.50", tax: "0.00" });
      expect(
        (await call("submit_expense_claim", { claim_id: draft.id, revision: draft.revision })).isError,
      ).toBe(true);
      const submitted = await call("submit_expense_claim", {
        claim_id: draft.id,
        revision: saved.data.claim.revision,
      });
      expect(submitted.data.status).toBe("submitted");
      const files = await call("list_expenses_record_attachments", {
        record_type: "expense_line",
        record: saved.data.line.id,
      });
      expect(files.data).toMatchObject({ locked: true, total: 0 });
    } finally {
      await close();
    }
  });
});
