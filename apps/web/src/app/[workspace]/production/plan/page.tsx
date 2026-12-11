import { addWeeks, parseFacilityParam, parsePeriod, weekStart } from "@knotworking/core";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@knotworking/ui/components/breadcrumb";
import type { Metadata } from "next";
import Link from "next/link";
import { SyncFacilityUrl } from "@/components/facilities";
import { PageHeader } from "@/components/page-header";
import { getFacilities, getPlanFromDemand, getWorkspaceToday } from "@/lib/api";
import { PlanFromDemandGrid } from "./plan-grid";
import { PLAN_RANGES, type PlanRange } from "./ranges";

export const metadata: Metadata = { title: "Plan from demand" };

/**
 * Production → plan batches from demand: per product and ISO week, demand against what is
 * already planned, the gap and the whole batches that cover it. Computed on read; the person
 * edits counts and dates and creates the batches they select.
 */
export default async function PlanFromDemandPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ from?: string; weeks?: string; facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  const [today, register] = await Promise.all([getWorkspaceToday(slug), getFacilities(slug)]);
  const from = (search.from && parsePeriod(search.from)) || weekStart(today);
  const weeks: PlanRange = PLAN_RANGES.find((r) => String(r) === search.weeks) ?? 4;
  const selected =
    parseFacilityParam(
      search.facility,
      register.facilities.filter((f) => f.status === "active"),
    ) ?? "all";
  const facilityIds = selected === "all" ? undefined : selected.join(",");
  const selectedFacilityId = selected !== "all" && selected.length === 1 ? selected[0]! : null;
  const plan = await getPlanFromDemand(slug, {
    from,
    to: addWeeks(from, weeks - 1),
    ...(facilityIds ? { facilityIds } : {}),
  });

  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <PageHeader>
        <Breadcrumb>
          <BreadcrumbList>
            <BreadcrumbItem>
              <BreadcrumbLink asChild>
                <Link href={`/${slug}/production?week=${from}`}>Production</Link>
              </BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              <BreadcrumbPage>Plan from demand</BreadcrumbPage>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        {/* Keyed by range and facility so edits start afresh when either changes. */}
        <PlanFromDemandGrid
          key={`${from}:${weeks}:${facilityIds ?? "all"}`}
          slug={slug}
          plan={plan}
          from={from}
          weeks={weeks}
          facility={search.facility}
          selectedFacilityId={selectedFacilityId}
        />
      </div>
    </>
  );
}
