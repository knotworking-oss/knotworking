import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { getBootstrap, getRoadmapHours } from "@/lib/api";
import { WorkloadView } from "./view";

export default async function WorkloadPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace: slug } = await params;
  const boot = await getBootstrap(slug);
  const manage = boot.modules.some((module) => module.id === "roadmap" && module.access === "manage");
  const hours = manage ? (await getRoadmapHours(slug)).hours : null;
  return (
    <>
      <PageHeader>
        <h1 className="font-medium">Team workload</h1>
      </PageHeader>
      <main className="workspace-content space-y-6 py-6">
        <Link className="text-sm underline" href={`/${slug}/roadmap`}>
          Roadmap
        </Link>
        <WorkloadView slug={slug} hours={hours} />
      </main>
    </>
  );
}
