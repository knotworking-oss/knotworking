import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { getGovernanceObjective } from "@/lib/api";
import { ObjectiveDetail } from "./objective-detail";

type Props = { params: Promise<{ workspace: string; id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { workspace, id } = await params;
  return { title: (await getGovernanceObjective(workspace, id)).objective.title };
}

/** One objective: its measure and progress, and the projects and initiatives that deliver it. */
export default async function ObjectivePage({ params }: Props) {
  const { workspace: slug, id } = await params;
  const { objective, links } = await getGovernanceObjective(slug, id);
  return (
    <>
      <PageHeader>
        <h1 className="font-medium">Management review</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <ObjectiveDetail slug={slug} objective={objective} links={links} />
      </div>
    </>
  );
}
