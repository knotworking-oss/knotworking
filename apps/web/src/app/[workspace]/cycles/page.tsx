import { requireModule } from "@/lib/api";
import { CyclesView } from "./cycles-view";

export default async function CyclesPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace } = await params;
  await Promise.all([requireModule(workspace, "cycles"), requireModule(workspace, "tasks")]);
  return <CyclesView />;
}
