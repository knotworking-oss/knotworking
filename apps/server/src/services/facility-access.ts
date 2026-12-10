import {
  ALL_FACILITIES,
  resolveFacilityAccess,
  type FacilityAccess,
  type FacilityCap,
  type FacilityScope,
  type MemberFacilityAccessUpdateInput,
  type WorkspaceRole,
} from "@knotworking/core";
import {
  facilities,
  memberFacilityAccess,
  recordChanges,
  users,
  workspaceMembers,
  type Database,
  type Executor,
} from "@knotworking/db";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { ApiError, badRequest, notFound } from "../errors";
import { lockMemberAdministration } from "./members";

const isAdminRole = (role: WorkspaceRole) => role === "owner" || role === "admin";

/** The stored facilities of a `selected` member (live facilities of the workspace only). */
export async function loadFacilityGrants(db: Executor, workspaceId: string, userId: string) {
  return db
    .select({ facilityId: memberFacilityAccess.facilityId, cap: memberFacilityAccess.cap })
    .from(memberFacilityAccess)
    .innerJoin(
      facilities,
      and(
        eq(facilities.id, memberFacilityAccess.facilityId),
        eq(facilities.workspaceId, workspaceId),
        isNull(facilities.deletedAt),
      ),
    )
    .where(
      and(
        eq(memberFacilityAccess.workspaceId, workspaceId),
        eq(memberFacilityAccess.userId, userId),
        isNull(memberFacilityAccess.deletedAt),
      ),
    );
}

/**
 * A member's facility access (`resolveFacilityAccess`). The scope is on the membership row, so
 * owners, admins and all-facilities members cost no query; a `selected` member costs one indexed
 * SELECT. Without `scope` it is read from the membership row first (inside a snapshot, for `/sync`).
 */
export async function loadFacilityAccess(
  db: Executor,
  workspaceId: string,
  member: { userId: string; role: WorkspaceRole; scope?: FacilityScope },
  /** An API token's facility allowlist (`null`: unrestricted). */
  allow?: readonly string[] | null,
): Promise<FacilityAccess> {
  if (isAdminRole(member.role) && !allow) return ALL_FACILITIES;
  let scope = member.scope;
  if (!scope) {
    const [row] = await db
      .select({ scope: workspaceMembers.facilityScope })
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, member.userId)));
    scope = row?.scope ?? "selected";
  }
  const grants =
    scope === "selected" && !isAdminRole(member.role)
      ? await loadFacilityGrants(db, workspaceId, member.userId)
      : [];
  return resolveFacilityAccess({ role: member.role, scope, grants, allow });
}

interface MemberFacilityAccessView {
  userId: string;
  /** Owners and admins always see every facility; their scope can't be edited. */
  locked: boolean;
  scope: FacilityScope;
  facilities: { facilityId: string; cap: FacilityCap }[];
  defaultFacilityId: string | null;
}

/** Admin view: every active member's facility scope, their facilities and their default facility. */
export async function listMemberFacilityAccess(db: Database, workspaceId: string) {
  const [members, grants] = await Promise.all([
    db
      .select({
        userId: workspaceMembers.userId,
        name: users.name,
        role: workspaceMembers.role,
        scope: workspaceMembers.facilityScope,
        defaultFacilityId: workspaceMembers.defaultFacilityId,
      })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), isNull(workspaceMembers.deletedAt)))
      .orderBy(asc(users.name)),
    db
      .select({
        userId: memberFacilityAccess.userId,
        facilityId: memberFacilityAccess.facilityId,
        cap: memberFacilityAccess.cap,
      })
      .from(memberFacilityAccess)
      .where(and(eq(memberFacilityAccess.workspaceId, workspaceId), isNull(memberFacilityAccess.deletedAt))),
  ]);
  const byUser = new Map<string, { facilityId: string; cap: FacilityCap }[]>();
  for (const g of grants) {
    const list = byUser.get(g.userId) ?? [];
    list.push({ facilityId: g.facilityId, cap: g.cap });
    byUser.set(g.userId, list);
  }
  return {
    members: members.map((m) => ({ name: m.name, role: m.role, ...view(m, byUser.get(m.userId) ?? []) })),
  };
}

function view(
  m: { userId: string; role: WorkspaceRole; scope: FacilityScope; defaultFacilityId: string | null },
  grants: { facilityId: string; cap: FacilityCap }[],
): MemberFacilityAccessView {
  const locked = isAdminRole(m.role);
  const scope = locked ? "all" : m.scope;
  return {
    userId: m.userId,
    locked,
    scope,
    facilities: scope === "selected" ? grants : [],
    defaultFacilityId: m.defaultFacilityId,
  };
}

async function activeMember(db: Executor, workspaceId: string, userId: string) {
  const [member] = await db
    .select({
      id: workspaceMembers.id,
      userId: workspaceMembers.userId,
      role: workspaceMembers.role,
      scope: workspaceMembers.facilityScope,
      defaultFacilityId: workspaceMembers.defaultFacilityId,
    })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
        isNull(workspaceMembers.deletedAt),
      ),
    );
  if (!member) throw notFound("Member");
  return member;
}

/** One member's facility scope (admins). */
export async function getMemberFacilityAccess(db: Database, workspaceId: string, userId: string) {
  const member = await activeMember(db, workspaceId, userId);
  return view(member, await loadFacilityGrants(db, workspaceId, userId));
}

/**
 * Sets a member's facility scope: `all`, or `selected` with the facilities they may use and a cap
 * each. Replaces their list. Owners and admins always see every facility (`409
 * always_all_facilities`). Every facility must be one of the workspace's, and the default facility
 * one the member can see. Recorded as `facility_access` in the sync log, so the member's open
 * clients fetch a new snapshot.
 */
export async function setMemberFacilityAccess(
  db: Database,
  workspaceId: string,
  actorId: string,
  userId: string,
  input: MemberFacilityAccessUpdateInput,
) {
  return db.transaction(async (tx) => {
    await lockMemberAdministration(tx, { id: workspaceId, userId: actorId });
    const member = await activeMember(tx, workspaceId, userId);
    if (isAdminRole(member.role)) {
      throw new ApiError(
        409,
        "always_all_facilities",
        "Owners and admins always have access to every facility",
      );
    }
    const wanted = input.facilities.map((g) => g.facilityId);
    const known = wanted.length
      ? await tx
          .select({ id: facilities.id })
          .from(facilities)
          .where(
            and(
              eq(facilities.workspaceId, workspaceId),
              inArray(facilities.id, wanted),
              isNull(facilities.deletedAt),
            ),
          )
      : [];
    if (known.length !== wanted.length) throw notFound("Facility");
    const defaultFacilityId =
      input.defaultFacilityId === undefined ? member.defaultFacilityId : input.defaultFacilityId;
    if (defaultFacilityId) {
      const [own] = await tx
        .select({ id: facilities.id })
        .from(facilities)
        .where(
          and(
            eq(facilities.id, defaultFacilityId),
            eq(facilities.workspaceId, workspaceId),
            isNull(facilities.deletedAt),
          ),
        );
      if (!own) throw notFound("Facility");
      if (input.scope === "selected" && !wanted.includes(defaultFacilityId)) {
        // A stale default (from before this change) is cleared rather than refused.
        if (input.defaultFacilityId !== undefined)
          throw badRequest("The default facility must be one of the member's facilities");
      }
    }
    const keptDefault =
      defaultFacilityId && (input.scope === "all" || wanted.includes(defaultFacilityId))
        ? defaultFacilityId
        : null;
    const now = new Date();
    await tx
      .update(workspaceMembers)
      .set({ facilityScope: input.scope, defaultFacilityId: keptDefault, updatedAt: now })
      .where(eq(workspaceMembers.id, member.id));
    // The list only means something for `selected`; `all` clears it, so switching back starts afresh.
    await tx
      .delete(memberFacilityAccess)
      .where(and(eq(memberFacilityAccess.workspaceId, workspaceId), eq(memberFacilityAccess.userId, userId)));
    if (input.facilities.length) {
      await tx
        .insert(memberFacilityAccess)
        .values(input.facilities.map((g) => ({ workspaceId, userId, facilityId: g.facilityId, cap: g.cap })));
    }
    await recordChanges(tx, workspaceId, actorId, [
      {
        entity: "facility_access",
        entityId: member.id,
        action: "upsert",
        data: { id: member.id, userId, scope: input.scope },
      },
    ]);
    return view(
      { ...member, scope: input.scope, defaultFacilityId: keptDefault },
      input.facilities.map((g) => ({ facilityId: g.facilityId, cap: g.cap })),
    );
  });
}
