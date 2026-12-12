import { SyncFacilityUrl } from "@/components/facilities";
import { selectedFacilityIds } from "@/lib/selected-facilities";
import type { Metadata } from "next";
import { SiteHeader } from "@/components/site-header";
import { getSiteActions, getSiteAreas, getStorageReadings, getStorageUnits } from "@/lib/api";
import { StorageBoard } from "./storage-board";

export const metadata: Metadata = { title: "Storage temperatures" };

export default async function StoragePage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  // The switcher's facilities (each programme's records are per facility).
  const facilityIds = await selectedFacilityIds(slug, search.facility);
  const [{ units }, { readings }, { actions }, { areas }] = await Promise.all([
    getStorageUnits(slug, facilityIds),
    getStorageReadings(slug, facilityIds),
    getSiteActions(slug, "open", facilityIds),
    getSiteAreas(slug, facilityIds),
  ]);
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <SiteHeader slug={slug} />
      <div className="flex-1 overflow-y-auto">
        <StorageBoard slug={slug} units={units} readings={readings} actions={actions} areas={areas} />
      </div>
    </>
  );
}
