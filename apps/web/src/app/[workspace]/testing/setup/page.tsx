import { selectedFacilityIds } from "@/lib/selected-facilities";
import { SyncFacilityUrl } from "@/components/facilities";
import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { getAllItems, getSamplingPoints, getTestLaboratories, getTestPlans } from "@/lib/api";
import { TestingNav } from "../testing-nav";
import { TestingSetup } from "./testing-setup";

export const metadata: Metadata = { title: "Testing setup" };

export default async function TestingSetupPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  const facilityIds = await selectedFacilityIds(slug, search.facility);
  const [labs, points, plans, items] = await Promise.all([
    getTestLaboratories(slug, "all"),
    getSamplingPoints(slug, "all", facilityIds),
    getTestPlans(slug, "all", facilityIds),
    getAllItems(slug, { status: "active" }),
  ]);
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <PageHeader>
        <h1 className="font-medium">Testing</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content flex flex-col gap-4 py-8">
          <TestingNav slug={slug} />
          <TestingSetup
            slug={slug}
            laboratories={labs.laboratories}
            points={points.points}
            plans={plans.plans}
            items={items.items}
          />
        </div>
      </div>
    </>
  );
}
