import {
  ALL_FACILITIES,
  canSeeFacility,
  facilityCap,
  type FacilityAccess,
  groupMaterialPurchases,
  purchaseOrderCreateSchema,
  productionBatchCreateSchema,
  type MaterialConversionInput,
  type MaterialConversionLineage,
  type MaterialSelection,
} from "@knotworking/core";
import {
  materialConversions,
  productionBatches,
  purchaseOrders,
  type Database,
  type Executor,
} from "@knotworking/db";
import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { ApiError, badRequest } from "../errors";
import { assertFacilityAccess, facilityPredicate, narrowFacilityAccess } from "../middleware/facilities";
import { executeLedgerCommand } from "./ledger-command";
import { projectMaterialPlan } from "./material-planning";
import { deliverNotifications, type NotificationRow } from "./notifications";
import { insertBatch } from "./ports/production";
import { createDraftOrder } from "./purchasing";

type Plan = Awaited<ReturnType<typeof projectMaterialPlan>>;
type Period = Plan["rows"][number]["periods"][number];
type PlannedItem = Plan["rows"][number]["item"];

const proposalKey = (itemId: string, dueOn: string) => `${itemId}/${dueOn}`;

const stalePlan = () =>
  new ApiError(
    409,
    "material_plan_stale",
    "Material requirements changed. Refresh and review the plan again.",
  );

/**
 * Strips lineage source entries pointing at production batches or earlier conversions the viewer
 * can't see, so stored conversion history and commandId replays never leak hidden facilities.
 */
async function scrubLineage<T extends { lineage: MaterialConversionLineage[] }>(
  db: Executor,
  workspaceId: string,
  access: FacilityAccess,
  rows: readonly T[],
): Promise<T[]> {
  if (access.all || rows.length === 0) return [...rows];
  const batchIds = new Set<string>();
  const originIds = new Set<string>();
  for (const row of rows) {
    for (const entry of row.lineage) {
      for (const src of entry.sources) {
        if (src.source === "batch" && src.referenceId) batchIds.add(src.referenceId);
        if (src.originConversionId) originIds.add(src.originConversionId);
      }
    }
  }
  const [visibleBatches, visibleOrigins] = await Promise.all([
    batchIds.size
      ? db
          .select({ id: productionBatches.id })
          .from(productionBatches)
          .where(
            and(
              eq(productionBatches.workspaceId, workspaceId),
              inArray(productionBatches.id, [...batchIds]),
              isNull(productionBatches.deletedAt),
              facilityPredicate(access, productionBatches.facilityId),
            ),
          )
      : [],
    originIds.size
      ? db
          .select({ id: materialConversions.id })
          .from(materialConversions)
          .leftJoin(
            purchaseOrders,
            and(
              eq(purchaseOrders.id, materialConversions.destinationId),
              eq(purchaseOrders.workspaceId, workspaceId),
              isNull(purchaseOrders.deletedAt),
            ),
          )
          .leftJoin(
            productionBatches,
            and(
              eq(productionBatches.id, materialConversions.destinationId),
              eq(productionBatches.workspaceId, workspaceId),
              isNull(productionBatches.deletedAt),
            ),
          )
          .where(
            and(
              eq(materialConversions.workspaceId, workspaceId),
              inArray(materialConversions.id, [...originIds]),
              or(
                facilityPredicate(access, purchaseOrders.facilityId),
                facilityPredicate(access, productionBatches.facilityId),
              ),
            ),
          )
      : [],
  ]);
  const visibleBatchSet = new Set(visibleBatches.map((b) => b.id));
  const visibleOriginSet = new Set(visibleOrigins.map((o) => o.id));
  return rows.map((row) => ({
    ...row,
    lineage: row.lineage.map((entry) => ({
      ...entry,
      sources: entry.sources.filter((src) => {
        if (src.source === "batch" && (!src.referenceId || !visibleBatchSet.has(src.referenceId)))
          return false;
        if (src.originConversionId && !visibleOriginSet.has(src.originConversionId)) return false;
        return true;
      }),
    })),
  }));
}

export async function listMaterialConversions(
  db: Database,
  workspaceId: string,
  offset: number,
  access: FacilityAccess = ALL_FACILITIES,
  facilityIds?: readonly string[],
) {
  const effective = narrowFacilityAccess(access, facilityIds);
  const pageSize = 50;
  const baseQuery = db
    .select({
      id: materialConversions.id,
      commandId: materialConversions.commandId,
      selection: materialConversions.selection,
      lineage: materialConversions.lineage,
      destinationId: materialConversions.destinationId,
      destinationReference: materialConversions.destinationReference,
      purchaseLineId: materialConversions.purchaseLineId,
      createdAt: materialConversions.createdAt,
    })
    .from(materialConversions);
  const conversions = await (
    effective.all
      ? baseQuery.where(eq(materialConversions.workspaceId, workspaceId))
      : baseQuery
          .leftJoin(
            purchaseOrders,
            and(
              eq(purchaseOrders.id, materialConversions.destinationId),
              eq(purchaseOrders.workspaceId, workspaceId),
              isNull(purchaseOrders.deletedAt),
            ),
          )
          .leftJoin(
            productionBatches,
            and(
              eq(productionBatches.id, materialConversions.destinationId),
              eq(productionBatches.workspaceId, workspaceId),
              isNull(productionBatches.deletedAt),
            ),
          )
          .where(
            and(
              eq(materialConversions.workspaceId, workspaceId),
              or(
                facilityPredicate(effective, purchaseOrders.facilityId),
                facilityPredicate(effective, productionBatches.facilityId),
              ),
            ),
          )
  )
    .orderBy(desc(materialConversions.createdAt), desc(materialConversions.id))
    .limit(pageSize + 1)
    .offset(offset);
  const page = await scrubLineage(db, workspaceId, effective, conversions.slice(0, pageSize));
  return { conversions: page, offset, hasMore: conversions.length > pageSize };
}

export async function convertMaterialProposals(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: MaterialConversionInput,
  /**
   * The caller's facilities: a batch goes at its line's or output location's facility (needing
   * write access there), else at the caller's default or only writable facility.
   */
  access: FacilityAccess = ALL_FACILITIES,
) {
  const notified: NotificationRow[] = [];
  const result = await executeLedgerCommand(
    db,
    workspaceId,
    actorId,
    "demand.material.convert",
    input,
    input,
    async (tx) => {
      const plan = await projectMaterialPlan(tx, workspaceId, input.query, access);
      if (plan.snapshot !== input.snapshot) throw stalePlan();

      const periods = new Map<string, { item: PlannedItem; period: Period }>();
      for (const { item, periods: rows } of plan.rows) {
        for (const period of rows) periods.set(proposalKey(item.id, period.date), { item, period });
      }

      function lineage(itemId: string, dueOn: string) {
        const entries = new Map<string, MaterialConversionLineage>();
        function visit(id: string, date: string) {
          const key = proposalKey(id, date);
          if (entries.has(key)) return;
          const planned = periods.get(key);
          const proposal = planned?.period.proposal;
          if (!planned || !proposal) throw stalePlan();
          const { item, period } = planned;
          entries.set(key, {
            itemId: id,
            itemCode: item.code,
            unit: item.baseUnit,
            dueOn: date,
            shortage: period.shortage,
            quantity: proposal.quantity,
            sources: period.sources,
            recipe: proposal.recipe,
          });
          for (const { parentProposal } of period.sources) {
            if (parentProposal) visit(parentProposal.itemId, parentProposal.date);
          }
        }
        visit(itemId, dueOn);
        return [...entries.values()];
      }

      function selected<T extends MaterialSelection>(selection: T) {
        const planned = periods.get(proposalKey(selection.itemId, selection.dueOn));
        const proposal = planned?.period.proposal;
        if (!planned || !proposal || proposal.action !== selection.action) throw stalePlan();
        if (selection.requiredOn < plan.today)
          throw badRequest("Choose order and batch dates on or after today");
        return {
          selection,
          proposal,
          item: planned.item,
          lineage: lineage(selection.itemId, selection.dueOn),
        };
      }

      const singleQueryFacility =
        input.query.facilityIds?.length === 1 && facilityCap(access, input.query.facilityIds[0]!) === "full"
          ? input.query.facilityIds[0]!
          : undefined;
      const buys = input.selections.filter((entry) => entry.action === "buy").map((entry) => selected(entry));
      const makes = input.selections
        .filter((entry) => entry.action === "make")
        .map((entry) => selected(entry));
      const links: (typeof materialConversions.$inferInsert)[] = [];
      for (const group of groupMaterialPurchases(buys)) {
        const { supplierId, locationId, requiredOn, facilityId } = group[0]!.selection;
        const targetFacility = facilityId ?? (locationId ? undefined : singleQueryFacility);
        const parsed = purchaseOrderCreateSchema.safeParse({
          supplierId,
          deliveryLocationId: locationId,
          ...(targetFacility ? { facilityId: targetFacility } : {}),
          expectedOn: requiredOn,
          lines: group.map(({ item, proposal }) => ({
            itemId: item.id,
            kind: "stock",
            unit: item.baseUnit,
            quantity: proposal.quantity,
          })),
        });
        if (!parsed.success)
          throw badRequest("A proposed purchase exceeds the order quantity or line limits");
        const draft = await createDraftOrder(
          tx,
          workspaceId,
          actorId,
          parsed.data,
          plan.today,
          undefined,
          access,
        );
        notified.push(...draft.notified);
        for (const [index, entry] of group.entries()) {
          const line = draft.order.lines.find((line) => line.lineNo === index + 1)!;
          links.push({
            workspaceId,
            actorId,
            commandId: input.commandId,
            snapshot: input.snapshot,
            selection: entry.selection,
            lineage: entry.lineage,
            destinationId: draft.order.id,
            destinationReference: draft.order.reference,
            purchaseLineId: line.id,
          });
        }
      }
      for (const { selection, proposal, item, lineage: sources } of makes) {
        const recipe = proposal.recipe!;
        const targetFacility =
          selection.facilityId ??
          (selection.lineId || selection.locationId ? undefined : singleQueryFacility);
        const parsed = productionBatchCreateSchema.safeParse({
          recipeId: recipe.id,
          batches: recipe.batches,
          plannedOn: selection.requiredOn,
          lineId: selection.lineId,
          outputLocationId: selection.locationId,
          ...(targetFacility ? { facilityId: targetFacility } : {}),
        });
        if (!parsed.success) throw badRequest("The proposed batch exceeds the production sizing limits");
        const batch = await insertBatch(tx, workspaceId, actorId, parsed.data, access);
        if (
          batch.outputItemId !== item.id ||
          batch.recipeVersionId !== recipe.versionId ||
          batch.plannedQuantity !== proposal.quantity
        )
          throw stalePlan();
        links.push({
          workspaceId,
          actorId,
          commandId: input.commandId,
          snapshot: input.snapshot,
          selection,
          lineage: sources,
          destinationId: batch.id,
          destinationReference: batch.batchCode,
          purchaseLineId: null,
        });
      }
      const created = await tx.insert(materialConversions).values(links).returning({
        id: materialConversions.id,
        selection: materialConversions.selection,
        lineage: materialConversions.lineage,
        destinationId: materialConversions.destinationId,
        destinationReference: materialConversions.destinationReference,
        purchaseLineId: materialConversions.purchaseLineId,
      });
      return { commandId: input.commandId, conversions: created };
    },
    async (tx) => {
      // On replay of an earlier commandId, verify the actor still has write access at every
      // destination facility produced by that command.
      if (access.all) return;
      const existing = await tx
        .select({
          poFacilityId: purchaseOrders.facilityId,
          batchFacilityId: productionBatches.facilityId,
        })
        .from(materialConversions)
        .leftJoin(
          purchaseOrders,
          and(
            eq(purchaseOrders.id, materialConversions.destinationId),
            eq(purchaseOrders.workspaceId, workspaceId),
            isNull(purchaseOrders.deletedAt),
          ),
        )
        .leftJoin(
          productionBatches,
          and(
            eq(productionBatches.id, materialConversions.destinationId),
            eq(productionBatches.workspaceId, workspaceId),
            isNull(productionBatches.deletedAt),
          ),
        )
        .where(
          and(
            eq(materialConversions.workspaceId, workspaceId),
            eq(materialConversions.actorId, actorId),
            eq(materialConversions.commandId, input.commandId),
          ),
        );
      for (const row of existing) {
        const fac = row.poFacilityId ?? row.batchFacilityId;
        if (!fac) throw new ApiError(404, "not_found", "Conversion destination not found");
        assertFacilityAccess(access, fac, "write", "Conversion");
      }
    },
  );
  void deliverNotifications(db, notified);
  return {
    ...result,
    conversions: await scrubLineage(db, workspaceId, access, result.conversions),
  };
}
