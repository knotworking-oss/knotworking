import type { Metadata } from "next";
import { SyncFacilityUrl } from "@/components/facilities";
import { HaccpHeader } from "@/components/haccp-header";
import { getHaccpDue, getHaccpLogs, getHaccpPlan, getHaccpPlans } from "@/lib/api";
import { selectedFacilityIds } from "@/lib/selected-facilities";
import { ChecksBoard } from "./checks-board";

export const metadata: Metadata = { title: "Today's checks" };

export default async function HaccpPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  // The switcher's facilities: each one's checks are due on its own day.
  const facilityIds = await selectedFacilityIds(slug, search.facility);
  const [due, { plans }, { logs }] = await Promise.all([
    getHaccpDue(slug, "all", facilityIds),
    getHaccpPlans(slug, "active", facilityIds),
    getHaccpLogs(slug, facilityIds ? { facilityIds } : {}),
  ]);
  // The CCPs of every current plan, for recording a check that isn't due yet.
  const current = await Promise.all(
    plans.filter((p) => p.currentVersion).map((p) => getHaccpPlan(slug, p.id)),
  );
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <HaccpHeader slug={slug} />
      <div className="flex-1 overflow-y-auto">
        <ChecksBoard
          slug={slug}
          due={due}
          logs={logs}
          plans={current.flatMap((p) =>
            p.currentVersion ? [{ id: p.id, code: p.code, name: p.name, ccps: p.currentVersion.ccps }] : [],
          )}
        />
      </div>
    </>
  );
}
