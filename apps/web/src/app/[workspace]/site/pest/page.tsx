import { SyncFacilityUrl } from "@/components/facilities";
import { selectedFacilityIds } from "@/lib/selected-facilities";
import type { Metadata } from "next";
import { SiteHeader } from "@/components/site-header";
import { getPestDevices, getPestTrends, getPestVisits, getSiteAreas } from "@/lib/api";
import { PestBoard } from "./pest-board";

export const metadata: Metadata = { title: "Pest control" };

export default async function PestPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  // The switcher's facilities (each programme's records are per facility).
  const facilityIds = await selectedFacilityIds(slug, search.facility);
  const [{ devices }, { visits }, { areas }, device, area, pest] = await Promise.all([
    getPestDevices(slug, facilityIds),
    getPestVisits(slug, facilityIds),
    getSiteAreas(slug, facilityIds),
    getPestTrends(slug, "device", facilityIds),
    getPestTrends(slug, "area", facilityIds),
    getPestTrends(slug, "pest", facilityIds),
  ]);
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <SiteHeader slug={slug} />
      <div className="flex-1 overflow-y-auto">
        <PestBoard
          slug={slug}
          devices={devices}
          visits={visits}
          areas={areas}
          trends={{ device, area, pest }}
        />
      </div>
    </>
  );
}
