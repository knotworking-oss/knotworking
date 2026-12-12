import { SyncFacilityUrl } from "@/components/facilities";
import { selectedFacilityIds } from "@/lib/selected-facilities";
import { facilityTimeZone } from "@knotworking/core";
import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { getShifts, getStaffList, getVisits, getBootstrap } from "@/lib/api";
import { weekRange } from "@/lib/attendance-format";
import { ShiftsView } from "./shifts-view";

export const metadata: Metadata = { title: "Shifts" };

const isoDate = /^\d{4}-\d{2}-\d{2}$/;

export default async function ShiftsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ from?: string; to?: string; issues?: string; facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  const boot = await getBootstrap(slug);
  const selected = await selectedFacilityIds(slug, search.facility);
  const active = boot.facilities.filter((f) => f.status === "active");
  const id =
    selected && !selected.includes(",")
      ? selected
      : boot.viewerFacilities.all
        ? boot.workspace.primaryFacilityId
        : boot.viewerFacilities.defaultFacilityId;
  const outlet = active.find((f) => f.id === id) ?? active[0];
  const week = weekRange(facilityTimeZone(outlet, boot.workspace.timeZone));
  const from = search.from && isoDate.test(search.from) ? search.from : week.from;
  const to = search.to && isoDate.test(search.to) && search.to >= from ? search.to : week.to;
  const issues = search.issues === "1";
  const [report, { staff }, { visits }] = await Promise.all([
    getShifts(slug, {
      ...(outlet ? { facilityId: outlet.id } : {}),
      from,
      to,
      ...(issues ? { issues: "true" as const } : {}),
    }),
    getStaffList(slug),
    getVisits(slug, { ...(outlet ? { facilityId: outlet.id } : {}), from, to }),
  ]);
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <PageHeader>
        <h1 className="font-medium">Attendance</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <ShiftsView
          key={report.facilityId}
          slug={slug}
          report={report}
          staff={staff}
          visits={visits}
          issuesOnly={issues}
        />
      </div>
    </>
  );
}
