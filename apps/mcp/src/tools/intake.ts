import { intakeQueueSchema } from "@knotworking/core";
import { READ, type ToolContext } from "./shared";

export function registerIntakeTools({ define, slugOf, workspaceParam }: ToolContext) {
  define(
    "list_intake_forms",
    {
      module: "intake",
      requiresModules: ["tasks"],
      resource: { name: "intake_forms", op: "list" },
      title: "List intake forms",
      description: "Read workspace submission forms. Form settings are visible to Intake managers.",
      annotations: READ,
      input: { workspace: workspaceParam },
    },
    async ({ workspace }, api) => {
      const slug = await slugOf(api, workspace);
      return api.call(api.client.v1.workspaces[":slug"].intake.forms.$get({ param: { slug } }));
    },
  );
  define(
    "list_intake_triage",
    {
      module: "intake",
      requiresModules: ["tasks"],
      resource: { name: "intake_triage", op: "list" },
      title: "List team triage requests",
      description:
        "Read active or snoozed triage tasks for a team UUID. Pass nextCursor as before for the next page.",
      annotations: READ,
      input: { workspace: workspaceParam, ...intakeQueueSchema.shape },
    },
    async ({ workspace, ...query }, api) => {
      const slug = await slugOf(api, workspace);
      return api.call(api.client.v1.workspaces[":slug"].intake.triage.$get({ param: { slug }, query }));
    },
  );
}
