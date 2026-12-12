import { SyncFacilityUrl } from "@/components/facilities";
import { selectedFacilityIds } from "@/lib/selected-facilities";
import type { Metadata } from "next";
import { SiteHeader } from "@/components/site-header";
import { getSiteDue } from "@/lib/api";
import { DueBoard } from "./due-board";

export const metadata: Metadata = { title: "Site programmes" };

export default async function SitePage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  // The switcher's facilities (each programme's records are per facility).
  const facilityIds = await selectedFacilityIds(slug, search.facility);
  const due = await getSiteDue(slug, "all", facilityIds);
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <SiteHeader slug={slug} />
      <div className="flex-1 overflow-y-auto">
        <DueBoard slug={slug} due={due} />
      </div>
    </>
  );
}
