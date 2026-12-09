import { wouldCreateReportingCycle, type MemberProfileInput, type WorkspaceRole } from "@knotworking/core";
import {
  accounts,
  lockWorkspaceLog,
  recordChanges,
  sessions,
  twoFactors,
  users,
  verifications,
  workspaceMembers,
  workspaces,
  type Database,
  type Executor,
  type Transaction,
} from "@knotworking/db";
import { and, asc, eq, isNull, like, max, ne, sql } from "drizzle-orm";
import type { Auth } from "../auth";
import { captureResetLink } from "../auth";
import type { CurrentWorkspace } from "../env";
import { ApiError, notFound } from "../errors";
import type { Mailer } from "../mailer";

const rank: Record<WorkspaceRole, number> = { owner: 3, admin: 2, member: 1, guest: 0 };
export const isAdmin = (role: WorkspaceRole) => rank[role] >= rank.admin;

export async function listMembers(db: Database, workspaceId: string) {
  const lastActive = db
    .select({ userId: sessions.userId, at: max(sessions.updatedAt).as("at") })
    .from(sessions)
    .groupBy(sessions.userId)
    .as("last_active");
  const hasPassword = db
    .select({ userId: accounts.userId })
    .from(accounts)
    .where(eq(accounts.providerId, "credential"))
    .as("has_password");
  const rows = await db
    .select({
      userId: users.id,
      name: users.name,
      email: users.email,
      avatarUrl: users.avatarUrl,
      role: workspaceMembers.role,
      title: workspaceMembers.title,
      department: workspaceMembers.department,
      reportsToUserId: workspaceMembers.reportsToUserId,
      joinedAt: workspaceMembers.createdAt,
      deactivatedAt: workspaceMembers.deletedAt,
      lastActiveAt: lastActive.at,
      hasPassword: sql<boolean>`${hasPassword.userId} is not null`,
      twoFactorEnabled: users.twoFactorEnabled,
    })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .leftJoin(lastActive, eq(lastActive.userId, users.id))
    .leftJoin(hasPassword, eq(hasPassword.userId, users.id))
    .where(eq(workspaceMembers.workspaceId, workspaceId))
    .orderBy(asc(users.name));
  return rows;
}

async function getMember(db: Executor, workspaceId: string, userId: string) {
  const [member] = await db
    .select()
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)));
  if (!member) throw notFound("Member");
  return member;
}

async function otherOwnerCount(db: Executor, workspaceId: string, userId: string) {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.role, "owner"),
        isNull(workspaceMembers.deletedAt),
        ne(workspaceMembers.userId, userId),
      ),
    );
  return row?.n ?? 0;
}

/** Admins manage members and admins; only owners can touch owners. */
function assertCanManage(
  actor: { role: WorkspaceRole },
  target: { role: WorkspaceRole },
  nextRole?: WorkspaceRole,
) {
  if (!isAdmin(actor.role)) throw new ApiError(403, "forbidden", "Only owners and admins can manage members");
  const touchesOwner = target.role === "owner" || nextRole === "owner";
  if (touchesOwner && actor.role !== "owner")
    throw new ApiError(403, "forbidden", "Only owners can manage owners");
}

/** Recheck administrative authority after serializing membership changes for the workspace. */
export async function lockMemberAdministration(tx: Transaction, actor: { id: string; userId: string }) {
  await lockWorkspaceLog(tx, actor.id);
  const member = await getMember(tx, actor.id, actor.userId);
  if (member.deletedAt || !isAdmin(member.role)) {
    throw new ApiError(403, "forbidden", "Only owners and admins can manage members");
  }
  return member;
}

export async function changeRole(
  db: Database,
  actor: CurrentWorkspace & { userId: string },
  userId: string,
  role: WorkspaceRole,
) {
  return db.transaction(async (tx) => {
    const currentActor = await lockMemberAdministration(tx, actor);
    const member = await getMember(tx, actor.id, userId);
    assertCanManage(currentActor, member, role);
    if (
      !member.deletedAt &&
      member.role === "owner" &&
      role !== "owner" &&
      (await otherOwnerCount(tx, actor.id, member.userId)) === 0
    ) {
      throw new ApiError(409, "last_owner", "A workspace needs at least one owner");
    }
    const [row] = await tx
      .update(workspaceMembers)
      .set({ role })
      .where(eq(workspaceMembers.id, member.id))
      .returning();
    await recordChanges(tx, actor.id, actor.userId, [
      { entity: "workspace_member", entityId: row!.id, action: "upsert", data: row },
    ]);
    return row!;
  });
}

/** Removes access immediately: membership is deactivated and the person is signed out everywhere. */
export async function deactivateMember(
  db: Database,
  actor: CurrentWorkspace & { userId: string },
  userId: string,
) {
  return db.transaction(async (tx) => {
    const currentActor = await lockMemberAdministration(tx, actor);
    const member = await getMember(tx, actor.id, userId);
    if (member.userId === currentActor.userId)
      throw new ApiError(409, "self", "You can't deactivate yourself");
    assertCanManage(currentActor, member);
    if (member.deletedAt) return member;
    const [row] = await tx
      .update(workspaceMembers)
      .set({ deletedAt: new Date() })
      .where(eq(workspaceMembers.id, member.id))
      .returning();
    const [stillActive] = await tx
      .select({ id: workspaceMembers.id })
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.userId, userId), isNull(workspaceMembers.deletedAt)))
      .limit(1);
    if (!stillActive) await tx.delete(sessions).where(eq(sessions.userId, userId));
    await recordChanges(tx, actor.id, actor.userId, [
      { entity: "workspace_member", entityId: row!.id, action: "delete" },
    ]);
    return row!;
  });
}

export async function reactivateMember(
  db: Database,
  actor: CurrentWorkspace & { userId: string },
  userId: string,
) {
  return db.transaction(async (tx) => {
    const currentActor = await lockMemberAdministration(tx, actor);
    const member = await getMember(tx, actor.id, userId);
    assertCanManage(currentActor, member);
    const [row] = await tx
      .update(workspaceMembers)
      .set({ deletedAt: null })
      .where(eq(workspaceMembers.id, member.id))
      .returning();
    await recordChanges(tx, actor.id, actor.userId, [
      { entity: "workspace_member", entityId: row!.id, action: "upsert", data: row },
    ]);
    return row!;
  });
}

/** Whether the account is an active member of a live workspace other than `workspaceId`. */
async function belongsElsewhere(db: Executor, workspaceId: string, userId: string) {
  const [elsewhere] = await db
    .select({ id: workspaceMembers.id })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(
      and(
        eq(workspaceMembers.userId, userId),
        ne(workspaceMembers.workspaceId, workspaceId),
        isNull(workspaceMembers.deletedAt),
        isNull(workspaces.deletedAt),
      ),
    )
    .limit(1);
  return Boolean(elsewhere);
}

/**
 * Creates a password-reset link for a member. It's emailed when SMTP is
 * configured, and always returned so an admin can share it directly.
 */
export async function createPasswordResetLink(
  db: Database,
  auth: Auth,
  mailer: Mailer,
  appUrl: string,
  actor: CurrentWorkspace & { userId: string },
  userId: string,
) {
  const member = await getMember(db, actor.id, userId);
  assertCanManage(actor, member);
  // A reset link lets the holder sign in as that person, so admins can only issue
  // them for members and guests; owners can issue them for anyone.
  if (actor.role !== "owner" && rank[member.role] >= rank[actor.role]) {
    throw new ApiError(403, "forbidden", "Only owners can create reset links for admins");
  }
  if (userId === actor.userId)
    throw new ApiError(409, "self", "Use “Forgot password?” to reset your own password");
  // A password belongs to the global account, while this actor's authority stops at this
  // workspace. Returning a reset credential for a shared account would let a workspace owner
  // take over the person's access in every other workspace (including as an owner there).
  if (await belongsElsewhere(db, actor.id, userId)) {
    throw new ApiError(
      403,
      "shared_account_reset",
      "This account belongs to other workspaces. Ask the person to use “Forgot password?” instead.",
    );
  }
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) throw notFound("Member");
  const url = await captureResetLink(() =>
    auth.api.requestPasswordReset({ body: { email: user.email, redirectTo: `${appUrl}/reset-password` } }),
  );
  if (!url) throw new ApiError(500, "reset_failed", "Couldn't create a reset link");
  return { url, emailed: mailer.configured };
}

/**
 * Turns off a member's two-factor sign-in, for someone who lost their authenticator and their
 * backup codes. Same authority as a password-reset link: owners for anyone, admins for members and
 * guests, never yourself (use your own security settings) and never an account that also belongs to
 * another workspace (this workspace's admins don't speak for that one). Deletes the secret and the
 * backup codes and forgets the member's trusted devices, then emails the member, so a reset they
 * didn't ask for doesn't go unnoticed. Sessions are left alone: a member who lost their device is
 * usually signed out already, and the next password sign-in has no second step until they set it up
 * again (a workspace that requires it sends them straight there).
 */
export async function resetMemberTwoFactor(
  db: Database,
  mailer: Mailer,
  appUrl: string,
  actor: CurrentWorkspace & { userId: string },
  userId: string,
  actorName: string,
) {
  const user = await db.transaction(async (tx) => {
    if (userId === actor.userId) {
      throw new ApiError(
        409,
        "self",
        "Turn off your own two-factor authentication in your security settings",
      );
    }
    const currentActor = await lockMemberAdministration(tx, actor);
    const member = await getMember(tx, actor.id, userId);
    assertCanManage(currentActor, member);
    if (currentActor.role !== "owner" && rank[member.role] >= rank[currentActor.role]) {
      throw new ApiError(403, "forbidden", "Only owners can reset two-factor authentication for admins");
    }
    if (await belongsElsewhere(tx, actor.id, userId)) {
      throw new ApiError(
        403,
        "shared_account_reset",
        "This account belongs to other workspaces, so it can't be reset from here. Ask the person to use a backup code.",
      );
    }
    const [row] = await tx
      .select({ name: users.name, email: users.email, twoFactorEnabled: users.twoFactorEnabled })
      .from(users)
      .where(eq(users.id, userId));
    if (!row) throw notFound("Member");
    const [secret] = await tx
      .select({ id: twoFactors.id })
      .from(twoFactors)
      .where(eq(twoFactors.userId, userId));
    if (!row.twoFactorEnabled && !secret) {
      throw new ApiError(
        409,
        "two_factor_not_enabled",
        `${row.name} doesn't have two-factor authentication on`,
      );
    }
    await tx.delete(twoFactors).where(eq(twoFactors.userId, userId));
    await tx.update(users).set({ twoFactorEnabled: false }).where(eq(users.id, userId));
    // "Trust this device" records (Better Auth keeps them as verification values keyed by the user).
    await tx
      .delete(verifications)
      .where(and(eq(verifications.value, userId), like(verifications.identifier, "trust-device-%")));
    return row;
  });
  let mailError: string | undefined;
  try {
    await mailer.send({
      to: user.email,
      subject: "Two-factor authentication was turned off on your Knotworking account",
      text:
        `Hi ${user.name},\n\n${actorName}, an administrator of ${actor.name}, turned off two-factor ` +
        `authentication on your Knotworking account. Your password still works, without a second step.\n\n` +
        `Set it up again from your security settings:\n${appUrl}/settings/security\n\n` +
        `If you didn't ask for this, tell a workspace owner and change your password.`,
    });
  } catch (err) {
    console.error(`[mail] couldn't send the two-factor reset notice to ${user.email}:`, err);
    mailError = "The member couldn't be emailed. Let them know yourself.";
  }
  return { emailed: mailer.configured && !mailError, mailError };
}

/**
 * Sets a member's place on the org chart: title, department, who they report to. Display only, so
 * any admin may set anyone's, owners included. The manager must be an active member, and the line
 * can't loop back (a reports to b reports to a); the workspace lock keeps two edits from making one.
 */
export async function setMemberProfile(
  db: Database,
  actor: CurrentWorkspace & { userId: string },
  userId: string,
  input: MemberProfileInput,
) {
  return db.transaction(async (tx) => {
    await lockMemberAdministration(tx, actor);
    const [member] = await tx
      .select()
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, actor.id), eq(workspaceMembers.userId, userId)));
    if (!member) throw notFound("Member");
    if (member.deletedAt)
      throw new ApiError(
        409,
        "member_deactivated",
        "Reactivate this member before changing their place on the org chart",
      );
    const managerId = input.reportsToUserId;
    if (managerId && managerId !== member.reportsToUserId) {
      if (managerId === userId)
        throw new ApiError(400, "invalid_input", "Someone can't report to themselves");
      const all = await tx
        .select({
          userId: workspaceMembers.userId,
          reportsToUserId: workspaceMembers.reportsToUserId,
          deletedAt: workspaceMembers.deletedAt,
        })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.workspaceId, actor.id));
      const manager = all.find((m) => m.userId === managerId);
      if (!manager || manager.deletedAt)
        throw new ApiError(400, "invalid_input", "The manager must be an active member of this workspace");
      const managerOf = new Map(all.map((m) => [m.userId, m.reportsToUserId]));
      if (wouldCreateReportingCycle(managerOf, userId, managerId))
        throw new ApiError(
          409,
          "reporting_cycle",
          "That would make a loop: the manager already reports to them",
        );
    }
    const [row] = await tx
      .update(workspaceMembers)
      .set(input)
      .where(eq(workspaceMembers.id, member.id))
      .returning();
    await recordChanges(tx, actor.id, actor.userId, [
      { entity: "workspace_member", entityId: row!.id, action: "upsert", data: row },
    ]);
    return row!;
  });
}
