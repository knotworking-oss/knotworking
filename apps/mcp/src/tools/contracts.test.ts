import { describe, expect, it } from "vitest";
import { connect } from "../testing/harness";

const modules = ["contracts"] as const;

describe("Contracts tools", () => {
  it("reads the register through the catalogue, with writes hidden until allowed", async () => {
    const { call, client, close } = await connect({ modules, listMode: "catalogue" });
    try {
      expect((await call("list_contracts", { workspace: "acme" })).data.contracts).toEqual([]);
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain("save_contract");
    } finally {
      await close();
    }
    const hidden = await connect({ modules });
    try {
      const names = (await hidden.client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("list_contracts");
      expect(names).toContain("get_contract");
      expect(names).toContain("list_contracts_record_attachments");
      expect(names).not.toContain("save_contract");
      expect(names).not.toContain("renew_contract");
      expect(names).not.toContain("terminate_contract");
    } finally {
      await hidden.close();
    }
  });

  it("records, edits, renews and terminates when the API access switches are on", async () => {
    const { call, fake, close } = await connect({
      modules,
      enable: ["contracts.edit", "contracts.manage"],
    });
    try {
      const today = fake.contracts.today;
      const invalid = await call("save_contract", {
        workspace: "acme",
        contract: { title: "No party", startDate: today, currency: "GBP" },
      });
      expect(invalid.isError).toBe(true);
      expect(JSON.stringify(invalid)).toContain("name the other party");

      const created = await call("save_contract", {
        workspace: "acme",
        contract: {
          title: "Waste collection",
          partyName: "Bins Ltd",
          startDate: "2026-01-01",
          endDate: "2026-11-30",
          noticePeriodDays: 30,
          currency: "GBP",
        },
      });
      expect(created.isError).toBe(false);
      expect(created.data).toMatchObject({ status: "expiring", noticeDeadline: "2026-10-31" });
      const id = created.data.id;

      const listed = await call("list_contracts", { workspace: "acme", status: "expiring" });
      expect(listed.data.contracts.map((c: { id: string }) => c.id)).toEqual([id]);
      expect(
        (await call("list_contracts", { workspace: "acme", expiringWithinDays: 7 })).data.contracts,
      ).toEqual([]);

      const noRevision = await call("save_contract", { workspace: "acme", contract_id: id, contract: {} });
      expect(noRevision.isError).toBe(true);
      const edited = await call("save_contract", {
        workspace: "acme",
        contract_id: id,
        expected_revision: 1,
        contract: { value: 1200 },
      });
      expect(edited.data).toMatchObject({ value: 1200, revision: 2 });

      const stale = await call("renew_contract", {
        workspace: "acme",
        contract_id: id,
        expected_revision: 1,
        end_date: "2027-11-30",
      });
      expect(stale.isError).toBe(true);
      const renewed = await call("renew_contract", {
        workspace: "acme",
        contract_id: id,
        expected_revision: 2,
        end_date: "2027-11-30",
      });
      expect(renewed.data).toMatchObject({ previousId: id, startDate: "2026-12-01", status: "active" });
      expect((await call("get_contract", { workspace: "acme", contract_id: id })).data.status).toBe(
        "renewed",
      );

      const ended = await call("terminate_contract", {
        workspace: "acme",
        contract_id: renewed.data.id,
        expected_revision: 1,
        terminated_on: today,
        reason: "Switched provider",
      });
      expect(ended.data).toMatchObject({ status: "terminated", terminationReason: "Switched provider" });
    } finally {
      await close();
    }
  });

  it("refuses writes the workspace has not allowed", async () => {
    const { call, fake, close } = await connect({ modules, enable: ["contracts.edit"] });
    try {
      fake.tokenActions.delete("contracts.edit");
      const refused = await call("save_contract", {
        workspace: "acme",
        contract: { title: "X", partyName: "Y", startDate: "2026-01-01", currency: "GBP" },
      });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused)).toContain("token_not_allowed");
    } finally {
      await close();
    }
  });
});
