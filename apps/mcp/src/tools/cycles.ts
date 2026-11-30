import { z } from "zod";
import { READ, type ToolContext } from "./shared";

export function registerCycleTools({ define, slugOf, workspaceParam }: ToolContext) {
  define(
    "list_cycle_reports",
    {
      module: "cycles",
      requiresModules: ["tasks"],
      resource: { name: "cycle_reports", op: "list" },
      title: "List team cycle reports",
      description:
        "Read planned and completed work, daily burndown and recent comparable velocity for a team's cycles.",
      annotations: READ,
      input: {
        workspace: workspaceParam,
        team_id: z.uuid(),
        before: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(20).optional(),
      },
    },
    async ({ workspace, team_id, before, limit }, api) => {
      const slug = await slugOf(api, workspace);
      return api.call(
        api.client.v1.workspaces[":slug"].cycles[":teamId"].reports.$get({
          param: { slug, teamId: team_id },
          query: { before: before?.toString(), limit: limit?.toString() },
        }),
      );
    },
  );
}
