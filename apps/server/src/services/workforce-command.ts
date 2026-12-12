import { assertStaffWrite } from "./staff-facilities";
import { staff, workforceShifts, type Database, type Transaction } from "@knotworking/db";
import { and, eq, inArray } from "drizzle-orm";
import { notFound } from "../errors";
import { assertFacilityAccess } from "../middleware/facilities";
import { requestFacilityAccess } from "../middleware/facility-recheck";
import { executeLedgerCommand } from "./ledger-command";
import { writableAccess } from "./production-facilities";

interface WorkforceReceipt {
  id?: string;
  shiftId?: string;
  staffId?: string;
  skipped?: { shiftId: string; staffId: string }[];
}

/** A saved receipt bypasses the command body. Recheck its references under the workspace lock
 * in case the actor's permissions or a worker's home have changed since the first request. */
export function workforceCommand<T extends WorkforceReceipt>(
  db: Database,
  ws: string,
  actor: string,
  operation: string,
  input: { commandId?: string },
  payload: unknown,
  execute: (tx: Transaction) => Promise<T>,
) {
  const access = requestFacilityAccess(ws);
  // A count alone cannot tell us which sites contributed to a generated rota.
  const writable = writableAccess(access);
  const scopedPayload =
    operation === "workforce.rota.generate" && !writable.all
      ? { payload, sites: [...writable.ids].sort() }
      : payload;
  return executeLedgerCommand(
    db,
    ws,
    actor,
    operation,
    input,
    scopedPayload,
    execute,
    undefined,
    async (tx, result) => {
      if (access.all) return result;
      const shiftId = operation.startsWith("workforce.shift.") ? result.id : result.shiftId;
      const shiftIds = new Set(result.skipped?.map((r) => r.shiftId));
      if (shiftId) shiftIds.add(shiftId);
      if (shiftIds.size) {
        const rows = await tx
          .select({ facilityId: workforceShifts.facilityId })
          .from(workforceShifts)
          .where(and(eq(workforceShifts.workspaceId, ws), inArray(workforceShifts.id, [...shiftIds])));
        if (rows.length !== shiftIds.size) throw notFound("Shift");
        for (const row of rows) assertFacilityAccess(access, row.facilityId, "write", "Shift");
      }
      const staffIds = new Set(result.skipped?.map((r) => r.staffId));
      if (result.staffId && !shiftId) staffIds.add(result.staffId);
      if (staffIds.size) {
        const rows = await tx
          .select({ home: staff.homeFacilityId })
          .from(staff)
          .where(and(eq(staff.workspaceId, ws), inArray(staff.id, [...staffIds])));
        if (rows.length !== staffIds.size) throw notFound("Staff member");
        for (const row of rows)
          if (result.skipped) assertFacilityAccess(access, row.home, "write", "Staff member");
          else assertStaffWrite(access, row.home, "Staff member");
      }
      return result;
    },
  );
}
