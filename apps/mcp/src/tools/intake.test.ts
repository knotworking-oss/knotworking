import { newId } from "@knotworking/core";
import { describe, expect, it } from "vitest";
import { connect } from "../testing/harness";

describe("Intake resources", () => {
  it("dispatches form and queue reads through the catalogue", async () => {
    const { call, close } = await connect({ modules: ["tasks", "intake"], listMode: "catalogue" });
    try {
      expect((await call("list_intake_forms", { workspace: "acme" })).data.forms).toEqual([
        { id: "form-1", name: "Facilities requests", visibility: "members", configuration: null },
      ]);
      const teamId = newId();
      expect((await call("list_intake_triage", { workspace: "acme", teamId, snoozed: "true" })).data).toEqual(
        {
          items: [],
          nextCursor: null,
          teamId,
          snoozed: "true",
        },
      );
    } finally {
      await close();
    }
  });

  it("requires Tasks alongside Intake", async () => {
    const { client, close } = await connect({ modules: ["intake"] });
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain("list_intake_triage");
    } finally {
      await close();
    }
  });
});
