"use client";
import { useState } from "react";
import { FacilityPicker } from "@/components/facilities";
import { useWritableFacilities, useFacilitySelection } from "@/lib/facilities";
import { useWorkspace } from "@/lib/workspace-store";

/** An optional group record can only be created by an all-facilities member. */
export function useRecordFacility(
  moduleId: "testing" | "defence" | "site" | "attendance" | "workforce",
  disabled = false,
) {
  const facilities = useWritableFacilities(moduleId);
  const { selection } = useFacilitySelection();
  const { facilityAccess } = useWorkspace();
  const group = moduleId === "defence" && facilityAccess.all;
  const [facilityId, setFacilityId] = useState<string | null>(() =>
    selection !== "all" && selection.length === 1 && facilities.some((f) => f.id === selection[0])
      ? selection[0]!
      : group
        ? null
        : (facilities[0]?.id ?? null),
  );
  const picker = (
    <FacilityPicker
      id={moduleId + "-facility"}
      facilities={facilities}
      disabled={disabled}
      mode={group ? "optional" : "required"}
      value={facilityId}
      onChange={setFacilityId}
    />
  );
  return { facilityId, facility: facilities.find((f) => f.id === facilityId), picker };
}
