import { selectedFacilityIds } from "@/lib/selected-facilities";
import { SyncFacilityUrl } from "@/components/facilities";
import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { getDefenceAssessments, getDefenceExercises } from "@/lib/api";
import { ExercisesBoard } from "./exercises-board";

export const metadata: Metadata = { title: "Food defence exercises" };

export default async function DefenceExercisesPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  const facilityIds = await selectedFacilityIds(slug, search.facility);
  const [{ exercises }, { assessments }] = await Promise.all([
    getDefenceExercises(slug, facilityIds),
    getDefenceAssessments(slug, facilityIds),
  ]);
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <PageHeader>
        <h1 className="font-medium">Food defence</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <ExercisesBoard
          slug={slug}
          exercises={exercises}
          assessments={assessments
            .filter((a) => a.status === "active")
            .map((a) => ({ id: a.id, title: a.title }))}
        />
      </div>
    </>
  );
}
