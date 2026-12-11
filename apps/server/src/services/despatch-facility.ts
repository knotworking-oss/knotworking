import { type FacilityAccess } from "@knotworking/core";
import { despatches } from "@knotworking/db";
import { and, eq } from "drizzle-orm";
import { notFound } from "../errors";
import { assertFacilityAccess, facilityPredicate } from "../middleware/facilities";

type DespatchFacility = Pick<typeof despatches.$inferSelect, "facilityId" | "facilityDefaulted">;

// A legacy despatch with no single ship-from facility needs group access until its lines are reviewed.
export function despatchFacilityPredicate(access: FacilityAccess) {
  return access.all
    ? undefined
    : and(eq(despatches.facilityDefaulted, false), facilityPredicate(access, despatches.facilityId));
}

export function assertDespatchFacility(
  access: FacilityAccess,
  row: DespatchFacility,
  needed: "read" | "write" = "read",
  what = "Despatch",
) {
  if (!access.all && row.facilityDefaulted) throw notFound(what);
  assertFacilityAccess(access, row.facilityId, needed, what);
}
