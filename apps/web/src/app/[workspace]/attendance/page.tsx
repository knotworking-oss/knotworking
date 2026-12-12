import { SyncFacilityUrl } from "@/components/facilities";
import { selectedFacilityIds } from "@/lib/selected-facilities";
import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { getOnSite, getRollCall, getRollCalls } from "@/lib/api";
import { OnSiteView } from "./on-site";

export const metadata: Metadata = { title: "On site" };

export default async function AttendancePage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ facility?: string }>;
}) {
  const { workspace: slug } = await params;
  const { facility } = await searchParams;
  const ids = await selectedFacilityIds(slug, facility);
  const onSite = await getOnSite(slug, ids?.includes(",") ? undefined : ids);
  const { rollCalls } = await getRollCalls(slug, onSite.facilityId);
  const open = rollCalls.find((r) => !r.endedAt);
  const current = open ? await getRollCall(slug, open.id) : null;
  return (
    <>
      <SyncFacilityUrl facility={facility} />
      <PageHeader>
        <h1 className="font-medium">Attendance</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <OnSiteView
          slug={slug}
          onSite={onSite}
          rollCalls={rollCalls}
          current={current}
          timeZone={onSite.timeZone}
        />
      </div>
    </>
  );
}
