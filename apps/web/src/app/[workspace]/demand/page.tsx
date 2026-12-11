import { addWeeks, parseFacilityParam, parsePeriod, weekStart } from "@knotworking/core";
import type { Metadata } from "next";
import { SyncFacilityUrl } from "@/components/facilities";
import { PageHeader } from "@/components/page-header";
import {
  getAllItems,
  getDemandPackUnits,
  getDemandSummary,
  getFacilities,
  getWorkspaceToday,
} from "@/lib/api";
import { DemandGrid } from "./demand-grid";
import { GRID_RANGES, type GridRange } from "./ranges";

export const metadata: Metadata = { title: "Demand" };

export default async function DemandPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ from?: string; weeks?: string; facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  const [today, register] = await Promise.all([getWorkspaceToday(slug), getFacilities(slug)]);
  const from = (search.from && parsePeriod(search.from)) || weekStart(today);
  const weeks: GridRange = GRID_RANGES.find((r) => String(r) === search.weeks) ?? 8;
  const selected =
    parseFacilityParam(
      search.facility,
      register.facilities.filter((f) => f.status === "active"),
    ) ?? "all";
  const facilityIds = selected === "all" ? undefined : selected.join(",");
  const selectedFacilityId = selected !== "all" && selected.length === 1 ? selected[0]! : null;
  const [summary, finished, wip, packs] = await Promise.all([
    getDemandSummary(slug, {
      from,
      to: addWeeks(from, weeks - 1),
      byCustomer: "true",
      ...(facilityIds ? { facilityIds } : {}),
    }),
    // Every finished and WIP product, however many: the grid's product picker offers them all.
    getAllItems(slug, { type: "finished", status: "active" }),
    getAllItems(slug, { type: "wip", status: "active" }),
    getDemandPackUnits(slug),
  ]);
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <PageHeader>
        <h1 className="font-medium">Demand</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <DemandGrid
          key={`${from}:${weeks}:${facilityIds ?? "all"}`}
          slug={slug}
          summary={summary}
          products={[...finished.items, ...wip.items]}
          packUnits={packs.packUnits}
          from={from}
          weeks={weeks}
          facility={search.facility}
          facilityIds={facilityIds}
          selectedFacilityId={selectedFacilityId}
        />
      </div>
    </>
  );
}
