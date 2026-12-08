import { RiskHeatMap } from "@/components/risk-register";
import { getRiskHeatMap } from "@/lib/api";

export default async function RiskHeatMapPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace } = await params;
  const data = await getRiskHeatMap(workspace);
  return (
    <main className="workspace-content flex-1 space-y-5 overflow-y-auto py-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold">Residual risk heat map</h1>
        <p className="text-sm text-muted-foreground">
          Counts of open, treating and accepted risks. Select a cell to see its risks.
        </p>
      </header>
      <RiskHeatMap {...data} registerHref={`/${workspace}/risk`} />
    </main>
  );
}
