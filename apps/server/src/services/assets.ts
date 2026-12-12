import {
  ALL_FACILITIES,
  type AssetCreateInput,
  type AssetKind,
  type AssetListQuery,
  type AssetStatus,
  type AssetUpdateInput,
  type FacilityAccess,
} from "@knotworking/core";
import {
  assets,
  haccpAssets,
  haccpCalibrationRecords,
  haccpCleaningRecords,
  notifications,
  productionDevices,
  siteAssets,
  siteMaintenanceTasks,
  siteChecklistTemplates,
  siteGlassItems,
  sitePestDevices,
  siteStorageUnits,
  lockWorkspaceLog,
  recordChanges,
  users,
  workspaceMembers,
  type ChangeInput,
  type Database,
  type Executor,
} from "@knotworking/db";
import { and, asc, count, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { ApiError, badRequest, notFound } from "../errors";
import { assertFacilityAccess, facilityPredicate, narrowFacilityAccess } from "../middleware/facilities";
import { assertActiveFacility, chooseNewFacility } from "./production-facilities";

/**
 * Assets module (`assets`): the shared register of areas, equipment, vehicles, IT, tools and other
 * assets. HACCP (cleaning and calibration schedule) and Site (areas, maintained equipment) build
 * on it with their own extension tables keyed by the asset's id; they use the helpers exported
 * here (`findAsset`, `assertArea`, `assetSummaries`) rather than reading the table themselves.
 *
 * - Archived, never deleted. Archiving and restoring are `manage`; the routes enforce it.
 * - A code is unique (case-insensitive) among the workspace's live assets.
 * - An area stays an area: other modules point at areas (where a pest device or a glass item is),
 *   so an asset can't change between `area` and another kind.
 * - Facility scope: areas require a facility; other assets may be group-owned (`null`) or in one
 *   facility. A child area or asset in an area must match its area's facility. Moving an area
 *   across facilities requires `manage` + all-facilities access and moves its descendants too.
 * - The sync log carries metadata only (kind, code, name, status, area, facilityId, revision):
 *   never cost, serial number, custodian or notes.
 */

type AssetRow = typeof assets.$inferSelect;

/** What other modules show of an asset: enough to name it and say whether it is in use. */
export interface AssetSummary {
  id: string;
  kind: AssetKind;
  facilityId: string | null;
  code: string | null;
  name: string;
  location: string | null;
  status: AssetStatus;
}

const change = (row: AssetRow): ChangeInput => ({
  entity: "asset",
  entityId: row.id,
  action: "upsert",
  facilityId: row.facilityId,
  data: {
    id: row.id,
    kind: row.kind,
    facilityId: row.facilityId,
    code: row.code,
    name: row.name,
    status: row.status,
    parentAreaId: row.parentAreaId,
    revision: row.revision,
    updatedAt: row.updatedAt,
  },
});

const like = (q: string) => `%${q.replace(/[!%_]/g, (ch) => `!${ch}`)}%`;

/** A live asset of this workspace visible to `access` (archived included), or 404. */
export async function findAsset(
  db: Executor,
  workspaceId: string,
  id: string,
  what = "Asset",
  access: FacilityAccess = ALL_FACILITIES,
) {
  const [row] = await db
    .select()
    .from(assets)
    .where(and(eq(assets.id, id), eq(assets.workspaceId, workspaceId), isNull(assets.deletedAt)));
  if (!row) throw notFound(what);
  assertFacilityAccess(access, row.facilityId, "read", what);
  return row;
}

/** An area must be a live, active asset of kind `area` in this workspace visible to `access`. */
export async function assertArea(
  db: Executor,
  workspaceId: string,
  areaId: string,
  access: FacilityAccess = ALL_FACILITIES,
  needed: "read" | "write" = "read",
): Promise<{ id: string; facilityId: string }> {
  const [row] = await db
    .select({ id: assets.id, status: assets.status, facilityId: assets.facilityId })
    .from(assets)
    .where(
      and(
        eq(assets.id, areaId),
        eq(assets.workspaceId, workspaceId),
        eq(assets.kind, "area"),
        isNull(assets.deletedAt),
      ),
    );
  if (!row) throw notFound("Area");
  assertFacilityAccess(access, row.facilityId, needed, "Area");
  if (row.status === "archived") {
    throw new ApiError(409, "area_archived", "That area is archived in the asset register");
  }
  return { id: row.id, facilityId: row.facilityId! };
}

/** Assets by id (archived or deleted included, so old records keep their names). */
export async function assetSummaries(db: Executor, ids: (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (wanted.length === 0) return new Map<string, AssetSummary>();
  const rows = await db
    .select({
      id: assets.id,
      kind: assets.kind,
      facilityId: assets.facilityId,
      code: assets.code,
      name: assets.name,
      location: assets.location,
      status: assets.status,
    })
    .from(assets)
    .where(inArray(assets.id, wanted));
  return new Map(rows.map((r) => [r.id, r]));
}

/** Live areas visible to `access`, for pickers: where devices, items, assets, units and checklists are. */
export async function listAreas(
  db: Executor,
  workspaceId: string,
  access: FacilityAccess = ALL_FACILITIES,
  facilityIds?: readonly string[],
) {
  return db
    .select({
      id: assets.id,
      code: assets.code,
      name: assets.name,
      location: assets.location,
      status: assets.status,
      facilityId: assets.facilityId,
      parentAreaId: assets.parentAreaId,
    })
    .from(assets)
    .where(
      and(
        eq(assets.workspaceId, workspaceId),
        eq(assets.kind, "area"),
        isNull(assets.deletedAt),
        facilityPredicate(narrowFacilityAccess(access, facilityIds), assets.facilityId, "required"),
      ),
    )
    .orderBy(asc(assets.name), asc(assets.id));
}

async function assertCodeFree(db: Executor, workspaceId: string, code: string, exceptId?: string) {
  const [taken] = await db
    .select({ id: assets.id })
    .from(assets)
    .where(
      and(
        eq(assets.workspaceId, workspaceId),
        isNull(assets.deletedAt),
        sql`lower(${assets.code}) = lower(${code})`,
        exceptId ? ne(assets.id, exceptId) : undefined,
      ),
    );
  if (taken) throw new ApiError(409, "code_taken", `Another asset uses the code "${code}"`);
}

async function assertMember(db: Executor, workspaceId: string, userId: string) {
  const [member] = await db
    .select({ id: workspaceMembers.id })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
        isNull(workspaceMembers.deletedAt),
      ),
    );
  if (!member) throw badRequest("The custodian must be a member of this workspace");
}

/** The parent must be an area, and an area can't end up inside itself. */
async function assertParent(
  db: Executor,
  workspaceId: string,
  parentId: string,
  selfId?: string,
  access: FacilityAccess = ALL_FACILITIES,
  needed: "read" | "write" = "read",
) {
  if (parentId === selfId) throw badRequest("An area can't be inside itself");
  const parent = await assertArea(db, workspaceId, parentId, access, needed);
  if (!selfId) return parent;
  const [result] = await db
    .select({
      invalid: sql<boolean>`(
      WITH RECURSIVE ancestors(id, parent_id) AS (
        SELECT id, parent_area_id FROM assets WHERE id = ${parentId} AND workspace_id = ${workspaceId}
        UNION
        SELECT a.id, a.parent_area_id FROM assets a
        JOIN ancestors p ON a.id = p.parent_id
        WHERE a.workspace_id = ${workspaceId}
      )
      SELECT EXISTS (SELECT 1 FROM ancestors WHERE id = ${selfId})
        OR NOT EXISTS (SELECT 1 FROM ancestors WHERE parent_id IS NULL)
    )`,
    })
    .from(assets)
    .where(and(eq(assets.id, parentId), eq(assets.workspaceId, workspaceId)));
  if (result?.invalid) throw badRequest("An area can't be placed inside a cycle");
  return parent;
}

/** Keep equipment references valid even when the modules that own them are switched off. */
async function assertEquipmentCanChangeKind(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select({
      linked: sql<boolean>`
      EXISTS (SELECT 1 FROM ${haccpAssets} WHERE ${haccpAssets.id} = ${id}
        AND (${haccpAssets.cleaningEvery} IS NOT NULL OR ${haccpAssets.calibrationEvery} IS NOT NULL))
      OR EXISTS (SELECT 1 FROM ${haccpCleaningRecords} WHERE ${haccpCleaningRecords.assetId} = ${id})
      OR EXISTS (SELECT 1 FROM ${haccpCalibrationRecords} WHERE ${haccpCalibrationRecords.assetId} = ${id})
      OR EXISTS (SELECT 1 FROM ${siteAssets} WHERE ${siteAssets.calibrationInstrumentId} = ${id})
      OR EXISTS (SELECT 1 FROM ${productionDevices} WHERE ${productionDevices.haccpAssetId} = ${id})
    `,
    })
    .from(assets)
    .where(and(eq(assets.id, id), eq(assets.workspaceId, workspaceId)));
  if (row?.linked) {
    throw new ApiError(
      409,
      "kind_fixed",
      "This equipment has linked schedules or records and must stay equipment",
    );
  }
}

async function describe(db: Executor, rows: AssetRow[]) {
  if (rows.length === 0) return [];
  const [areas, names] = await Promise.all([
    assetSummaries(
      db,
      rows.map((r) => r.parentAreaId),
    ),
    (async () => {
      const wanted = [...new Set(rows.map((r) => r.custodianId).filter((v): v is string => !!v))];
      if (wanted.length === 0) return new Map<string, string>();
      const found = await db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(inArray(users.id, wanted));
      return new Map(found.map((u) => [u.id, u.name]));
    })(),
  ]);
  return rows.map(({ workspaceId: _ws, deletedAt: _d, ...row }) => {
    const area = row.parentAreaId ? (areas.get(row.parentAreaId) ?? null) : null;
    return {
      ...row,
      parentArea: area
        ? { id: area.id, code: area.code, name: area.name, status: area.status, facilityId: area.facilityId }
        : null,
      custodianName: row.custodianId ? (names.get(row.custodianId) ?? null) : null,
    };
  });
}

export async function listAssets(
  db: Database,
  workspaceId: string,
  query: AssetListQuery,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const where: (SQL | undefined)[] = [
    eq(assets.workspaceId, workspaceId),
    isNull(assets.deletedAt),
    facilityPredicate(narrowFacilityAccess(access, query.facilityIds), assets.facilityId, "optional"),
  ];
  if (query.kind) where.push(eq(assets.kind, query.kind));
  if (query.areaId) where.push(eq(assets.parentAreaId, query.areaId));
  if (query.status !== "all") where.push(eq(assets.status, query.status));
  if (query.q) {
    const pattern = like(query.q);
    where.push(
      or(
        ...[assets.name, assets.code, assets.serialNumber, assets.manufacturer, assets.model].map(
          (column) => sql`${column} ilike ${pattern} escape '!'`,
        ),
      ),
    );
  }
  const [rows, [total]] = await Promise.all([
    db
      .select()
      .from(assets)
      .where(and(...where))
      .orderBy(asc(assets.name), asc(assets.id))
      .limit(query.limit)
      .offset(query.offset),
    db
      .select({ n: count() })
      .from(assets)
      .where(and(...where)),
  ]);
  return { assets: await describe(db, rows), total: total?.n ?? 0, limit: query.limit, offset: query.offset };
}

export async function getAsset(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const row = await findAsset(db, workspaceId, id, "Asset", access);
  const [described] = await describe(db, [row]);
  const [inside] = await db
    .select({ n: count() })
    .from(assets)
    .where(
      and(
        eq(assets.parentAreaId, id),
        isNull(assets.deletedAt),
        facilityPredicate(access, assets.facilityId, "optional"),
      ),
    );
  return { ...described!, assetsInside: inside?.n ?? 0 };
}

export async function createAsset(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: AssetCreateInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const row = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    if (input.code) await assertCodeFree(tx, workspaceId, input.code);
    let facilityId: string | null;
    if (input.parentAreaId) {
      const parent = await assertParent(tx, workspaceId, input.parentAreaId, undefined, access, "write");
      await assertActiveFacility(tx, workspaceId, parent.facilityId);
      if (input.facilityId !== undefined && input.facilityId !== parent.facilityId) {
        throw new ApiError(
          400,
          "facility_mismatch",
          input.kind === "area"
            ? "A child area must be in the same facility as its parent area"
            : "An asset in an area must be in the same facility as its area",
        );
      }
      facilityId = parent.facilityId;
    } else if (input.kind === "area") {
      if (input.facilityId === null) throw badRequest("An area must belong to a facility");
      facilityId = await chooseNewFacility(tx, workspaceId, actorId, access, input.facilityId, "area");
    } else if (input.facilityId) {
      assertFacilityAccess(access, input.facilityId, "write", "Facility");
      await assertActiveFacility(tx, workspaceId, input.facilityId);
      facilityId = input.facilityId;
    } else {
      facilityId = null;
    }
    if (input.custodianId) await assertMember(tx, workspaceId, input.custodianId);
    const { id, facilityId: _reqFacility, ...fields } = input;
    const [created] = await tx
      .insert(assets)
      .values({ ...(id ? { id } : {}), ...fields, workspaceId, facilityId })
      .returning();
    await recordChanges(tx, workspaceId, actorId, [change(created!)]);
    return created!;
  });
  return getAsset(db, workspaceId, row.id, access);
}

/** Rows of a raw `execute`: postgres.js returns an array, PGlite an object with `rows`. */
const rowsOf = <T>(result: unknown): T[] =>
  Array.isArray(result) ? (result as T[]) : ((result as { rows?: T[] }).rows ?? []);

export async function updateAsset(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: AssetUpdateInput,
  access: FacilityAccess = ALL_FACILITIES,
  options: { canManage?: boolean } = {},
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const asset = await findAsset(tx, workspaceId, id, "Asset", access);
    assertFacilityAccess(access, asset.facilityId, "write", "Asset");
    const { expectedRevision, ...patch } = input;
    if (expectedRevision !== undefined && expectedRevision !== asset.revision) {
      throw new ApiError(
        409,
        "asset_changed",
        "This asset changed since you opened it; reload and try again",
      );
    }
    if (patch.kind && patch.kind !== asset.kind && (patch.kind === "area" || asset.kind === "area")) {
      throw new ApiError(
        409,
        "kind_fixed",
        "An area stays an area, and other assets can't become areas: other records point at areas",
      );
    }
    if (asset.kind === "equipment" && patch.kind && patch.kind !== asset.kind) {
      await assertEquipmentCanChangeKind(tx, workspaceId, id);
    }
    if (patch.code) await assertCodeFree(tx, workspaceId, patch.code, id);
    if (patch.custodianId) await assertMember(tx, workspaceId, patch.custodianId);

    const nextParentAreaId = patch.parentAreaId !== undefined ? patch.parentAreaId : asset.parentAreaId;
    let nextFacilityId: string | null;
    if (nextParentAreaId) {
      let parentFacilityId: string;
      if (patch.parentAreaId !== undefined && patch.parentAreaId !== asset.parentAreaId) {
        const parent = await assertParent(tx, workspaceId, nextParentAreaId, id, access, "write");
        parentFacilityId = parent.facilityId;
      } else {
        const parent = await findAsset(tx, workspaceId, nextParentAreaId, "Area", access);
        parentFacilityId = parent.facilityId!;
      }
      if (patch.facilityId !== undefined && patch.facilityId !== parentFacilityId) {
        throw new ApiError(
          400,
          "facility_mismatch",
          asset.kind === "area"
            ? "A child area must be in the same facility as its parent area"
            : "An asset in an area must be in the same facility as its area",
        );
      }
      nextFacilityId = parentFacilityId;
    } else if (patch.facilityId !== undefined) {
      if (asset.kind === "area" && patch.facilityId === null) {
        throw badRequest("An area must belong to a facility");
      }
      nextFacilityId = patch.facilityId;
    } else {
      nextFacilityId = asset.facilityId;
    }

    const moving = nextFacilityId !== asset.facilityId;
    if (moving) {
      if (asset.kind === "area") {
        if (!access.all) {
          throw new ApiError(
            403,
            "facility_scope_required",
            "Moving an area to another facility requires access to every facility",
          );
        }
        if (options.canManage === false) {
          throw new ApiError(
            403,
            "module_forbidden",
            "Moving an area to another facility requires manage access on Assets",
          );
        }
      } else if (asset.facilityId !== null && nextFacilityId === null && !access.all) {
        throw new ApiError(
          403,
          "facility_scope_required",
          "Making a facility asset group-wide requires access to every facility",
        );
      }
      if (nextFacilityId !== null) {
        assertFacilityAccess(access, nextFacilityId, "write", "Facility");
        await assertActiveFacility(tx, workspaceId, nextFacilityId);
      }
    }

    const [updated] = await tx
      .update(assets)
      .set({
        ...patch,
        facilityId: nextFacilityId,
        ...(asset.kind === "area" && (moving || patch.facilityId !== undefined)
          ? { facilityDefaulted: false }
          : {}),
        revision: asset.revision + 1,
      })
      .where(eq(assets.id, id))
      .returning();

    const changes: ChangeInput[] = [change(updated!)];
    if (moving) {
      const movedIds = [id];
      if (asset.kind === "area") {
        const descendants = rowsOf<{ id: string }>(
          await tx.execute(sql`
            WITH RECURSIVE tree(id) AS (
              SELECT id FROM assets
              WHERE parent_area_id = ${id} AND workspace_id = ${workspaceId} AND deleted_at IS NULL
              UNION
              SELECT a.id FROM assets a
              JOIN tree t ON a.parent_area_id = t.id
              WHERE a.workspace_id = ${workspaceId} AND a.deleted_at IS NULL
            )
            SELECT id FROM tree
          `),
        );
        const descIds = descendants.map((d) => d.id);
        if (descIds.length > 0) {
          const movedRows = await tx
            .update(assets)
            .set({
              facilityId: nextFacilityId,
              facilityDefaulted: false,
              revision: sql`${assets.revision} + 1`,
            })
            .where(and(eq(assets.workspaceId, workspaceId), inArray(assets.id, descIds)))
            .returning();
          for (const row of movedRows) {
            changes.push(change(row));
            movedIds.push(row.id);
          }
        }
        // Move the registers anchored to this area tree. Signed checks, visits and readings
        // retain their original outlet. The facility_scope events below refresh both outlets.
        if (nextFacilityId) {
          for (const table of [siteGlassItems, sitePestDevices, siteStorageUnits] as const) {
            await tx
              .update(table)
              .set({ facilityId: nextFacilityId, facilityDefaulted: false })
              .where(and(eq(table.workspaceId, workspaceId), inArray(table.areaId, movedIds)));
          }
          await tx
            .update(siteChecklistTemplates)
            .set({ facilityId: nextFacilityId })
            .where(
              and(
                eq(siteChecklistTemplates.workspaceId, workspaceId),
                inArray(siteChecklistTemplates.areaId, movedIds),
              ),
            );
        }
      }
      // Keep maintenance_due notifications aligned with the moved asset(s)' new facility.
      const taskRows = await tx
        .select({ id: siteMaintenanceTasks.id })
        .from(siteMaintenanceTasks)
        .where(
          and(
            eq(siteMaintenanceTasks.workspaceId, workspaceId),
            inArray(siteMaintenanceTasks.assetId, movedIds),
          ),
        );
      const taskIds = taskRows.map((t) => t.id);
      if (taskIds.length > 0) {
        await tx
          .update(notifications)
          .set({ facilityId: nextFacilityId })
          .where(
            and(
              eq(notifications.workspaceId, workspaceId),
              eq(notifications.type, "maintenance_due"),
              sql`${notifications.data}->>'subjectId' = any(${sql.param(taskIds)}::text[])`,
            ),
          );
      }
      for (const site of [asset.facilityId, nextFacilityId]) {
        if (!site) continue;
        changes.push({
          entity: "facility_scope",
          entityId: site,
          action: "upsert",
          facilityId: site,
          data: { reason: "reassigned" },
        });
      }
    }
    await recordChanges(tx, workspaceId, actorId, changes);
  });
  return getAsset(db, workspaceId, id, access);
}

/** Archives or restores an asset (`manage`). An archived asset keeps its history; nothing new is recorded against it. */
export async function setAssetStatus(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  status: AssetStatus,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const asset = await findAsset(tx, workspaceId, id, "Asset", access);
    assertFacilityAccess(access, asset.facilityId, "write", "Asset");
    if (status === "active" && asset.facilityId !== null) {
      await assertActiveFacility(tx, workspaceId, asset.facilityId);
    }
    if (asset.status === status) return;
    const [updated] = await tx
      .update(assets)
      .set({ status, revision: asset.revision + 1 })
      .where(eq(assets.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [change(updated!)]);
  });
  return getAsset(db, workspaceId, id, access);
}
