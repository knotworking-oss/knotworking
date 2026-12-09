import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { canReadModule, getGovernanceObjectives, getRoadmap } from "@/lib/api";
import { RoadmapView } from "./view";

export default async function RoadmapPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ initiative?: string; q?: string }>;
}) {
  const { workspace: slug } = await params;
  const [roadmap, governance, bi] = await Promise.all([
    getRoadmap(slug),
    canReadModule(slug, "governance"),
    canReadModule(slug, "bi"),
  ]);
  const query = await searchParams;
  const initiative = typeof query.initiative === "string" ? query.initiative : undefined;
  const q = typeof query.q === "string" ? query.q : undefined;
  const objectives = governance
    ? (await getGovernanceObjectives(slug)).objectives
        .filter((row) => row.status === "open")
        .map(({ id, title }) => ({ id, title }))
    : null;
  return (
    <>
      <PageHeader>
        <h1 className="font-medium">Roadmap</h1>
      </PageHeader>
      <main className="workspace-content space-y-6 py-6">
        <nav aria-label="Roadmap views" className="flex flex-wrap gap-4 text-sm">
          <Link className="underline" href={`/${slug}/roadmap/workload`}>
            Team workload
          </Link>
          {bi && (
            <Link className="underline" href={`/${slug}/dashboards`}>
              Delivery and throughput dashboards
            </Link>
          )}
        </nav>
        <RoadmapView
          key={`${initiative ?? ""}:${q ?? ""}`}
          initialInitiative={initiative}
          initialQuery={q}
          slug={slug}
          data={roadmap}
          objectives={objectives}
        />
      </main>
    </>
  );
}
