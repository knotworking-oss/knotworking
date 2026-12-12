import { SyncFacilityUrl } from "@/components/facilities";
import { selectedFacilityIds } from "@/lib/selected-facilities";
import type { Metadata } from "next";
import { SiteHeader } from "@/components/site-header";
import { getGlassBreakages, getGlassChecks, getGlassItems, getSiteAreas } from "@/lib/api";
import { GlassBoard } from "./glass-board";

export const metadata: Metadata = { title: "Glass and brittle plastics" };

export default async function GlassPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  // The switcher's facilities (each programme's records are per facility).
  const facilityIds = await selectedFacilityIds(slug, search.facility);
  const [{ items }, { breakages }, { areas }, { checks }] = await Promise.all([
    getGlassItems(slug, facilityIds),
    getGlassBreakages(slug, facilityIds),
    getSiteAreas(slug, facilityIds),
    getGlassChecks(slug, facilityIds),
  ]);
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <SiteHeader slug={slug} />
      <div className="flex-1 overflow-y-auto">
        <GlassBoard slug={slug} items={items} breakages={breakages} areas={areas} checks={checks} />
      </div>
    </>
  );
}
