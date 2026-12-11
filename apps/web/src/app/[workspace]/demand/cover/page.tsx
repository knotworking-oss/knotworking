import { addWeeks, formatWeek, parseFacilityParam, parsePeriod, weekStart } from "@knotworking/core";
import type { Metadata } from "next";
import { SyncFacilityUrl } from "@/components/facilities";
import { PageHeader } from "@/components/page-header";
import {
  canReadModule,
  getDemandCapacity,
  getDemandCoverage,
  getFacilities,
  getWorkspaceToday,
} from "@/lib/api";
import { GRID_RANGES, type GridRange } from "../ranges";
import { CapacityCard } from "./capacity-card";
import { CoverView } from "./cover-view";

export const metadata: Metadata = { title: "Demand cover" };

export default async function DemandCoverPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ from?: string; weeks?: string; short?: string; facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  const [today, register] = await Promise.all([getWorkspaceToday(slug), getFacilities(slug)]);
  const thisWeek = weekStart(today);
  const parsed = search.from ? parsePeriod(search.from) : null;
  // Cover starts no earlier than this week: stock is what is on the shelf now.
  const from = parsed && parsed > thisWeek ? parsed : thisWeek;
  const weeks: GridRange = GRID_RANGES.find((r) => String(r) === search.weeks) ?? 8;
  const shortOnly = search.short === "1";
  const selected =
    parseFacilityParam(
      search.facility,
      register.facilities.filter((f) => f.status === "active"),
    ) ?? "all";
  const facilityIds = selected === "all" ? undefined : selected.join(",");
  const coverage = await getDemandCoverage(slug, {
    from,
    to: addWeeks(from, weeks - 1),
    ...(shortOnly ? { shortOnly: "true" as const } : {}),
    ...(facilityIds ? { facilityIds } : {}),
  });
  const capacity = (await canReadModule(slug, "production"))
    ? await getDemandCapacity(slug, {
        from,
        to: addWeeks(from, weeks - 1),
        ...(facilityIds ? { facilityIds } : {}),
      })
    : null;
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <PageHeader>
        <h1 className="font-medium">Demand</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <CoverView
          slug={slug}
          coverage={coverage}
          from={formatWeek(from)}
          fromDate={from}
          thisWeek={thisWeek}
          weeks={weeks}
          shortOnly={shortOnly}
          facility={search.facility}
        />
        {capacity && <CapacityCard slug={slug} capacity={capacity} />}
      </div>
    </>
  );
}
