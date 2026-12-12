import { selectedFacilityIds } from "@/lib/selected-facilities";
import { SyncFacilityUrl } from "@/components/facilities";
import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { getDefenceAssessments } from "@/lib/api";
import { AssessmentsBoard } from "./assessments-board";

export const metadata: Metadata = { title: "Food defence assessments" };

export default async function DefenceAssessmentsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  const facilityIds = await selectedFacilityIds(slug, search.facility);
  const { assessments } = await getDefenceAssessments(slug, facilityIds);
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <PageHeader>
        <h1 className="font-medium">Food defence</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <AssessmentsBoard slug={slug} assessments={assessments} />
      </div>
    </>
  );
}
