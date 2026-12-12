import type { Metadata } from "next";
import { SyncFacilityUrl } from "@/components/facilities";
import { HaccpHeader } from "@/components/haccp-header";
import { selectedFacilityIds } from "@/lib/selected-facilities";
import {
  getCalibrationRecords,
  getCleaningRecords,
  getHaccpAssets,
  getHaccpDue,
  getMembers,
} from "@/lib/api";
import { RecordsBoard } from "./records-board";

export const metadata: Metadata = { title: "Cleaning and calibration" };

export default async function HaccpRecordsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  const facilityIds = await selectedFacilityIds(slug, search.facility);
  const [{ assets }, cleaning, calibration, due, { members }] = await Promise.all([
    getHaccpAssets(slug, facilityIds),
    getCleaningRecords(slug, facilityIds),
    getCalibrationRecords(slug, facilityIds),
    getHaccpDue(slug, "all", facilityIds),
    getMembers(slug),
  ]);
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <HaccpHeader slug={slug} />
      <div className="flex-1 overflow-y-auto">
        <RecordsBoard
          slug={slug}
          assets={assets}
          cleaning={cleaning.records}
          calibration={calibration.records}
          checks={due.checks.filter((c) => c.kind !== "ccp")}
          members={members.filter((m) => !m.deactivatedAt).map((m) => ({ id: m.userId, name: m.name }))}
        />
      </div>
    </>
  );
}
