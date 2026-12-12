import { SyncFacilityUrl } from "@/components/facilities";
import { selectedFacilityIds } from "@/lib/selected-facilities";
import type { Metadata } from "next";
import { SiteHeader } from "@/components/site-header";
import {
  canReadModule,
  requireModule,
  getChecklistChecks,
  getChecklistTemplates,
  getProductionBatches,
  getSiteAreas,
} from "@/lib/api";
import { ChecksBoard } from "@/components/checks-board";

export const metadata: Metadata = { title: "Pre-start and changeover checks" };

export default async function ChecksPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  // The switcher's facilities (each programme's records are per facility).
  const facilityIds = await selectedFacilityIds(slug, search.facility);
  await requireModule(slug, "checklists");
  const production = await canReadModule(slug, "production");
  const [{ templates }, { checks }, { areas }, { batches }] = await Promise.all([
    getChecklistTemplates(slug, facilityIds),
    getChecklistChecks(slug, facilityIds),
    getSiteAreas(slug, facilityIds),
    production ? getProductionBatches(slug, { status: "all" }) : { batches: [] },
  ]);
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <SiteHeader slug={slug} />
      <div className="flex-1 overflow-y-auto">
        <ChecksBoard
          slug={slug}
          templates={templates}
          checks={checks}
          areas={areas}
          withProduction={production}
          batches={batches.slice(0, 100).map((b) => ({ id: b.id, label: b.batchCode }))}
        />
      </div>
    </>
  );
}
