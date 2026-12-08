import { describe, expect, it } from "vitest";
import { connect } from "../testing/harness";

describe("Risk register tools", () => {
  it("lists and reads risks, reviews and the heat map without Tasks", async () => {
    const { call, client, fake, close } = await connect({
      modules: ["risk"],
      listMode: "catalogue",
      enable: ["risk.create_task"],
    });
    try {
      const risk = fake.risk.fixture;
      const found = await call("list_risks", {
        workspace: "acme",
        owner_id: risk.ownerId,
        status: "treating",
        q: "refrig",
      });
      expect(found.data.rows).toMatchObject([{ id: risk.id, scores: { residual: { score: 4 } } }]);
      expect(fake.risk.listQueries.at(-1)).toMatchObject({ ownerId: risk.ownerId, status: "treating" });
      expect((await call("get_risk", { risk_id: risk.id })).data.risk.id).toBe(risk.id);
      expect((await call("list_risk_reviews", { risk_id: risk.id })).data.rows[0].notes).toBe(
        "Checked backup power",
      );
      expect((await call("get_risk_heat_map")).data.cells).toHaveLength(25);
      expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(
        "create_risk_treatment_task",
      );
    } finally {
      await close();
    }
  });

  it("creates a treatment task only with the action switch and the Tasks module", async () => {
    const denied = await connect({ modules: ["risk", "tasks"] });
    try {
      expect((await denied.client.listTools()).tools.map((tool) => tool.name)).not.toContain(
        "create_risk_treatment_task",
      );
    } finally {
      await denied.close();
    }
    const { call, fake, close } = await connect({ modules: ["risk", "tasks"], enable: ["risk.create_task"] });
    try {
      const risk = fake.risk.fixture;
      const action = await call("add_risk_treatment_action", {
        risk_id: risk.id,
        action: { description: "Test the backup", completed: false },
      });
      const args = {
        risk_id: risk.id,
        action_id: action.data.id,
        task: { teamId: risk.ownerId, title: "Test the backup" },
      };
      const created = await call("create_risk_treatment_task", args);
      expect(created.data.taskId).toBe(fake.risk.actions[0]?.taskId);
      expect((await call("create_risk_treatment_task", args)).isError).toBe(true);
      expect(
        (
          await call("update_risk", {
            risk_id: risk.id,
            patch: { revision: risk.revision, status: "accepted" },
          })
        ).data.status,
      ).toBe("accepted");
    } finally {
      await close();
    }
  });
});
