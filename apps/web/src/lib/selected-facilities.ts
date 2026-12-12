import { parseFacilityParam } from "@knotworking/core";
import { getBootstrap } from "./api";

export async function selectedFacilityIds(slug: string, facility?: string) {
  if (!facility || facility === "all") return undefined;
  const { facilities } = await getBootstrap(slug);
  const selection = parseFacilityParam(
    facility,
    facilities.filter((f) => f.status === "active"),
  );
  return !selection || selection === "all" ? undefined : selection.join(",");
}
