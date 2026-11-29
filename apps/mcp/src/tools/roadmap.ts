import { READ, type ToolContext } from "./shared";

export function registerRoadmapTools({ define, slugOf, workspaceParam }: ToolContext) {
  define(
    "list_initiatives",
    {
      module: "roadmap",
      requiresModules: ["tasks"],
      resource: { name: "initiatives", op: "list" },
      title: "List roadmap initiatives",
      description: "Find initiatives and portfolios, including their parent and linked project IDs.",
      annotations: READ,
      input: { workspace: workspaceParam },
    },
    async ({ workspace }, api) => {
      const slug = await slugOf(api, workspace);
      return api.call(api.client.v1.workspaces[":slug"].roadmap.initiatives.$get({ param: { slug } }));
    },
  );
}
