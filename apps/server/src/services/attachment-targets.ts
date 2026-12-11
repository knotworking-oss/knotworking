import {
  attachmentTargets,
  isAttachmentTargetType,
  type AttachmentTargetType,
  type ModuleId,
} from "@knotworking/core";
import {
  riskRegisterRisks,
  bookingResources,
  recruitmentCandidates,
  hseRecords,
  hseEntries,
  hsePermits,
  haccpCalibrationRecords,
  haccpCleaningRecords,
  haccpCorrectiveActions,
  items,
  npdProjects,
  defenceExercises,
  contracts,
  fieldJobs,
  purchaseInvoices,
  purchaseOrders,
  purchaseReceipts,
  qualityAudits,
  qualityComplaints,
  qualityNonconformances,
  qualityRecallTests,
  siteGlassBreakages,
  sops,
  specifications,
  supplierQuestionnaires,
  suppliers,
  serviceDeskMessages,
  serviceDeskTickets,
  tasks,
  testingSamples,
  trainingRecords,
  type Executor,
} from "@knotworking/db";
import { and, eq, isNull } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { findExpenseReceiptClaim } from "./expenses";

/**
 * The registry of records a file can be attached to. Adding a target is one entry in
 * `attachmentTargets` (core: sync entity type, module, label, kinds) plus one in `targets` below
 * (its table and when it is locked); routes, sync filtering, the MCP listing and the web panel
 * all read from those. Each entry says:
 *  - the module whose access rules apply (from core, so clients agree);
 *  - how to load the record inside the workspace (null if it is missing, soft-deleted or another
 *    workspace's);
 *  - when the record is `locked`: signed off or append-only (an approved supplier, a closed
 *    action, a released breakage). Files can still be added to a locked record as evidence, but
 *    its existing files can no longer be deleted.
 */
export interface AttachmentTarget {
  module: ModuleId;
  load(db: Executor, workspaceId: string, id: string): Promise<{ locked: boolean } | null>;
  /**
   * The record's facility when its entity is facility-scoped (docs/plans/multi-site.md, section 5):
   * its own column or its anchor's. Absent for targets that aren't scoped (every target today);
   * a module that scopes a target adds it. Listing, downloading, attaching and deleting check it,
   * and the attachment's sync changes carry it.
   */
  facility?(db: Executor, workspaceId: string, id: string): Promise<string | null>;
}

/** The facility of the record a file hangs on, or null (tasks, documents and unscoped targets). */
export async function attachmentFacility(
  db: Executor,
  workspaceId: string,
  parent: { entityType?: string | null; entityId?: string | null },
): Promise<string | null> {
  if (!parent.entityType || !parent.entityId || !isAttachmentTargetType(parent.entityType)) return null;
  const resolve = attachmentTargetRegistry[parent.entityType].facility;
  return resolve ? resolve(db, workspaceId, parent.entityId) : null;
}

interface TargetTable {
  id: PgColumn;
  workspaceId: PgColumn;
  deletedAt?: PgColumn;
}
type Row = Record<string, unknown>;

const targets: Record<
  Exclude<AttachmentTargetType, "expense_line">,
  {
    table: TargetTable;
    locked: (row: Row) => boolean;
    facility?: AttachmentTarget["facility"];
  }
> = {
  risk_register_risk: { table: riskRegisterRisks, locked: (r) => r.status === "closed" },
  // Reference files for a room, vehicle or piece of equipment: never final.
  booking_resource: { table: bookingResources, locked: () => false },
  service_desk_message: { table: serviceDeskMessages, locked: () => true },
  // A CV or other papers. Who may see them is checked per candidate (routes/attachments.ts).
  // Locked once anonymised: nothing is attached to an erased candidate.
  recruitment_candidate: { table: recruitmentCandidates, locked: (r) => r.anonymisedAt != null },
  hse_record: { table: hseRecords, locked: () => true },
  hse_entry: { table: hseEntries, locked: () => true },
  hse_permit: { table: hsePermits, locked: () => true },
  // Append-only: a competency sign-off or a void is a one-way decision.
  training_record: { table: trainingRecords, locked: (r) => r.signedOffAt != null || r.voidedAt != null },
  supplier: { table: suppliers, locked: (r) => r.approvalStatus === "approved" },
  item: { table: items, locked: () => false },
  // A reviewed questionnaire's evidence is final.
  supplier_questionnaire: {
    table: supplierQuestionnaires,
    locked: (r) => r.status === "accepted" || r.status === "rejected",
  },
  quality_complaint: { table: qualityComplaints, locked: (r) => r.status === "closed" },
  quality_nonconformance: { table: qualityNonconformances, locked: (r) => r.status === "closed" },
  site_glass_breakage: { table: siteGlassBreakages, locked: (r) => r.status === "released" },
  haccp_corrective_action: { table: haccpCorrectiveActions, locked: (r) => r.status === "closed" },
  purchase_order: {
    table: purchaseOrders,
    locked: (r) => r.status === "closed" || r.status === "cancelled",
    facility: async (db, workspaceId, id) => {
      const [row] = await db
        .select({ facilityId: purchaseOrders.facilityId })
        .from(purchaseOrders)
        .where(
          and(
            eq(purchaseOrders.id, id),
            eq(purchaseOrders.workspaceId, workspaceId),
            isNull(purchaseOrders.deletedAt),
          ),
        );
      return row?.facilityId ?? null;
    },
  },
  // Approved invoices are immutable (a correction is a new version), and so is their evidence.
  purchase_invoice: {
    table: purchaseInvoices,
    locked: (r) => r.status !== "draft",
    facility: async (db, workspaceId, id) => {
      const [row] = await db
        .select({ facilityId: purchaseInvoices.facilityId })
        .from(purchaseInvoices)
        .where(
          and(
            eq(purchaseInvoices.id, id),
            eq(purchaseInvoices.workspaceId, workspaceId),
            isNull(purchaseInvoices.deletedAt),
          ),
        );
      return row?.facilityId ?? null;
    },
  },
  // An audit is final once completed or cancelled; its working papers can be added to until then.
  quality_audit: { table: qualityAudits, locked: (r) => r.status !== "planned" },
  // A recall test is recorded complete and never edited (a mistake is voided), so its evidence
  // (trace sheets, photos) is final from the start: files can be added, never removed.
  quality_recall_test: { table: qualityRecallTests, locked: () => true },
  // The first receipt row of a delivery stands for the whole delivery (the delivery note, photos of
  // the load). Receipts are append-only (a correction is a reversal on the lot), but a wrong photo
  // may still be removed by its uploader or a manager, so the delivery is never locked.
  purchase_receipt: {
    table: purchaseReceipts,
    locked: () => false,
    facility: async (db, workspaceId, id) => {
      const [row] = await db
        .select({ facilityId: purchaseOrders.facilityId })
        .from(purchaseReceipts)
        .innerJoin(purchaseOrders, eq(purchaseOrders.id, purchaseReceipts.purchaseOrderId))
        .where(
          and(
            eq(purchaseReceipts.id, id),
            eq(purchaseReceipts.workspaceId, workspaceId),
            eq(purchaseOrders.workspaceId, workspaceId),
            isNull(purchaseOrders.deletedAt),
          ),
        );
      return row?.facilityId ?? null;
    },
  },
  // A single line of a delivery (the receipt row itself): its own photos, never locked for the same reason.
  purchase_receipt_line: {
    table: purchaseReceipts,
    locked: () => false,
    facility: async (db, workspaceId, id) => {
      const [row] = await db
        .select({ facilityId: purchaseOrders.facilityId })
        .from(purchaseReceipts)
        .innerJoin(purchaseOrders, eq(purchaseOrders.id, purchaseReceipts.purchaseOrderId))
        .where(
          and(
            eq(purchaseReceipts.id, id),
            eq(purchaseReceipts.workspaceId, workspaceId),
            eq(purchaseOrders.workspaceId, workspaceId),
            isNull(purchaseOrders.deletedAt),
          ),
        );
      return row?.facilityId ?? null;
    },
  },
  // Append-only: a calibration is never edited, so its certificate is final once filed.
  haccp_calibration_record: { table: haccpCalibrationRecords, locked: () => true },
  // Locked once a second person has verified the cleaning.
  haccp_cleaning_record: { table: haccpCleaningRecords, locked: (r) => r.verifiedAt != null },
  // Not locked as a whole: a file stays removable while no draft or version uses it
  // (`deleteAttachment` refuses the others), so unused uploads can be cleaned up.
  sop: { table: sops, locked: () => false },
  // Not locked: a new version's sheet is filed beside the old ones, which stay as evidence.
  specification: { table: specifications, locked: () => false },
  // The report is evidence for the result: final once the sample is complete or cancelled.
  // Locked once launched or cancelled: the record of how the product came to be is final.
  npd_project: { table: npdProjects, locked: (r) => r.status === "launched" || r.status === "cancelled" },
  // Not locked: debrief notes and photos may follow the exercise.
  defence_exercise: { table: defenceExercises, locked: () => false },
  // A term's papers are final once it is terminated or renewed (the next term has its own files).
  contract: { table: contracts, locked: (r) => r.status === "terminated" || r.status === "renewed" },
  testing_sample: { table: testingSamples, locked: (r) => r.status !== "awaiting_results" },
  // The photos and papers of a job are its record once the customer signed it off (or it was cancelled).
  field_job: { table: fieldJobs, locked: (r) => r.status === "signed_off" || r.status === "cancelled" },
};

export const attachmentTargetRegistry = Object.fromEntries(
  (Object.keys(attachmentTargets) as AttachmentTargetType[]).map((type) => {
    if (type === "expense_line") {
      const load: AttachmentTarget["load"] = async (db, workspaceId, id) => {
        const claim = await findExpenseReceiptClaim(db, workspaceId, id);
        return claim ? { locked: claim.status !== "draft" } : null;
      };
      return [type, { module: attachmentTargets[type].module, load }];
    }
    const { table, locked, facility } = targets[type];
    const load: AttachmentTarget["load"] = async (db, workspaceId, id) => {
      if (type === "service_desk_message") {
        const [row] = await db
          .select({ id: serviceDeskMessages.id })
          .from(serviceDeskMessages)
          .innerJoin(serviceDeskTickets, eq(serviceDeskTickets.taskId, serviceDeskMessages.taskId))
          .innerJoin(tasks, eq(tasks.id, serviceDeskTickets.taskId))
          .where(
            and(
              eq(serviceDeskMessages.id, id),
              eq(serviceDeskMessages.workspaceId, workspaceId),
              eq(serviceDeskTickets.workspaceId, workspaceId),
              eq(tasks.workspaceId, workspaceId),
              isNull(tasks.deletedAt),
              isNull(serviceDeskMessages.surveyId),
            ),
          );
        return row ? { locked: locked(row) } : null;
      }
      const [row] = await db
        .select()
        .from(table as never)
        .where(
          and(
            eq(table.id, id),
            eq(table.workspaceId, workspaceId),
            ...(table.deletedAt ? [isNull(table.deletedAt)] : []),
          ),
        );
      return row ? { locked: locked(row as Row) } : null;
    };
    return [type, { module: attachmentTargets[type].module, load, ...(facility ? { facility } : {}) }];
  }),
) as Record<AttachmentTargetType, AttachmentTarget>;
