import { getRiskMatrix, requireModule } from "@/lib/api";
import { RiskMatrixEditor } from "./matrix-editor";

export const metadata = { title: "Risk matrix settings" };

export default async function RiskMatrixPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace } = await params;
  await requireModule(workspace, "risk", "manage");
  const data = await getRiskMatrix(workspace);
  return (
    <main className="workspace-content flex-1 space-y-5 overflow-y-auto py-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold">Risk matrix settings</h1>
        <p className="text-sm text-muted-foreground">
          Likelihood × impact gives a score from 1 to 25. Band limits are inclusive.
        </p>
      </header>
      <RiskMatrixEditor key={data.revision ?? "default"} data={data} />
    </main>
  );
}
