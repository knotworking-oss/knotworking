import { expect, it } from "vitest";
import { connect } from "../testing/harness";

it("lists initiatives through the roadmap tool and respects module visibility", async () => {
  const enabled = await connect({ defaultWorkspace: "acme", modules: ["tasks", "roadmap"] });
  const disabled = await connect({ defaultWorkspace: "acme", modules: ["tasks"] });
  try {
    const result = await enabled.call("list_initiatives", {});
    expect(result.isError).toBe(false);
    expect(result.data.initiatives[0]).toMatchObject({ name: "Website launch", projectIds: [] });
    expect((await disabled.client.listTools()).tools.map((tool) => tool.name)).not.toContain(
      "list_initiatives",
    );
  } finally {
    await Promise.all([enabled.close(), disabled.close()]);
  }
});
