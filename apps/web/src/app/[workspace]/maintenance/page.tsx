import { parseFacilityParam } from "@knotworking/core";
import type { Metadata } from "next";
import { SyncFacilityUrl } from "@/components/facilities";
import {
  canReadModule,
  getCalibrationInstruments,
  getFacilities,
  getMembers,
  getMaintenanceAssets,
  getMaintenanceRecords,
  getMaintenanceTasks,
  getMaintenanceAreas,
  getWorkOrders,
} from "@/lib/api";
import { MaintenanceBoard } from "./maintenance-board";

export const metadata: Metadata = { title: "Planned maintenance" };

export default async function MaintenancePage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  // Calibration instruments are HACCP's records: shown only when the viewer can read HACCP.
  const [calibration, register] = await Promise.all([canReadModule(slug, "haccp"), getFacilities(slug)]);
  const selected =
    parseFacilityParam(
      search.facility,
      register.facilities.filter((f) => f.status === "active"),
    ) ?? "all";
  const facilityIds = selected === "all" ? undefined : selected.join(",");
  const [{ assets }, { tasks }, { records }, { areas }, { workOrders }, { instruments }, { members }] =
    await Promise.all([
      getMaintenanceAssets(slug, facilityIds),
      getMaintenanceTasks(slug, facilityIds),
      getMaintenanceRecords(slug, facilityIds),
      getMaintenanceAreas(slug, facilityIds),
      getWorkOrders(slug, facilityIds),
      calibration ? getCalibrationInstruments(slug, facilityIds) : { instruments: [] },
      getMembers(slug),
    ]);
  return (
    <div className="flex-1 overflow-y-auto">
      <SyncFacilityUrl facility={search.facility} />
      <MaintenanceBoard
        slug={slug}
        assets={assets}
        tasks={tasks}
        records={records}
        areas={areas}
        workOrders={workOrders}
        instruments={instruments}
        calibration={calibration}
        members={members.filter((m) => !m.deactivatedAt).map((m) => ({ id: m.userId, name: m.name }))}
      />
    </div>
  );
}
