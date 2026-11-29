import { getBootstrap, getIntakeForms, getIntakeTriage, getTaskCustomFields, requireModule } from "@/lib/api";
import { intakeQueueSchema } from "@knotworking/core";
import { IntakeView } from "./intake-view";

export default async function IntakePage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ team?: string; before?: string; snoozed?: string }>;
}) {
  const { workspace } = await params;
  const { team, before, snoozed } = await searchParams;
  const [boot] = await Promise.all([
    getBootstrap(workspace),
    requireModule(workspace, "intake"),
    requireModule(workspace, "tasks"),
  ]);
  const teamId = boot.teams.find((row) => row.id === team)?.id ?? boot.teams[0]?.id;
  const managing = boot.modules.some((row) => row.id === "intake" && row.access === "manage");
  const [{ forms }, queue, definitions] = await Promise.all([
    getIntakeForms(workspace),
    teamId
      ? getIntakeTriage(workspace, {
          teamId,
          before: intakeQueueSchema.shape.before.safeParse(before).data,
          snoozed: snoozed === "true" ? "true" : undefined,
        })
      : { items: [], nextCursor: null },
    managing ? getTaskCustomFields(workspace).then(({ fields }) => fields) : [],
  ]);
  return (
    <main className="workspace-content space-y-6 py-6">
      <h1 className="text-xl font-semibold">Intake</h1>
      <IntakeView
        forms={forms}
        queue={queue}
        definitions={definitions}
        teamId={teamId}
        snoozed={snoozed === "true"}
      />
    </main>
  );
}
