import { accounts, users, verifications, workspaceMembers, workspaces, type Executor } from "@knotworking/db";
import { and, asc, eq, isNull, like } from "drizzle-orm";
import type { Credential } from "../env";
import { ApiError } from "../errors";

/**
 * Two-factor sign-in, the parts Knotworking adds around Better Auth's `twoFactor` plugin
 * (apps/server/src/auth.ts): the account's status for clients, and the workspace requirement.
 *
 * The requirement applies to accounts that have a **password**. Better Auth only challenges
 * password sign-ins for a second factor; Google, Microsoft and GitHub sign-ins rely on the
 * provider's own MFA, so an account with no password is exempt. An account with a password but no
 * second factor is refused even when this session came from OAuth, because its password alone
 * would get anyone in. API tokens are separate credentials and are never refused for this.
 */

/** Whether the account can sign in with a password (has a credential account with a hash). */
export async function hasPassword(db: Executor, userId: string) {
  const [row] = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.userId, userId), eq(accounts.providerId, "credential")))
    .limit(1);
  return Boolean(row);
}

/** The account's sign-in security, for the account settings page (`GET /v1/me`). */
export async function accountSecurity(db: Executor, userId: string) {
  const [user] = await db
    .select({ twoFactorEnabled: users.twoFactorEnabled })
    .from(users)
    .where(eq(users.id, userId));
  return { twoFactorEnabled: user?.twoFactorEnabled ?? false, hasPassword: await hasPassword(db, userId) };
}

/** The live workspaces this person belongs to that require two-factor sign-in. */
export async function workspacesRequiringTwoFactor(db: Executor, userId: string) {
  return db
    .select({ slug: workspaces.slug, name: workspaces.name })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(
      and(
        eq(workspaceMembers.userId, userId),
        eq(workspaces.requireTwoFactor, true),
        isNull(workspaceMembers.deletedAt),
        isNull(workspaces.deletedAt),
      ),
    )
    .orderBy(asc(workspaces.name));
}

/** `details.workspace` names the workspace that refused, so clients can come back to it. */
export const twoFactorRequired = (workspace?: string) =>
  new ApiError(
    403,
    "two_factor_required",
    "This workspace requires two-factor authentication. Turn it on in your account's security settings to continue.",
    workspace ? { workspace } : undefined,
  );

/**
 * Whether a session must set up two-factor sign-in before going on: a sign-in session (never an API
 * token) of an account with a password and no second factor.
 */
export async function sessionNeedsTwoFactor(db: Executor, credential: Credential, userId: string) {
  return credential.kind === "session" && !credential.twoFactorEnabled && (await hasPassword(db, userId));
}

/**
 * New or wider API tokens would outlive the requirement (tokens are exempt), so a session that a
 * workspace would refuse can neither mint one nor widen an existing one's token actions or order
 * cap. Tokens made before still work, and revoking one is always allowed.
 */
export async function assertMayManageApiTokens(db: Executor, credential: Credential, userId: string) {
  if (!(await sessionNeedsTwoFactor(db, credential, userId))) return;
  if ((await workspacesRequiringTwoFactor(db, userId)).length > 0) throw twoFactorRequired();
}

/**
 * Forgets every browser the account trusted with "Trust this device". Better Auth keeps each one as
 * a verification value (identifier `trust-device-…`, value the user id) and, when two-factor is
 * turned off, deletes only the current browser's. Called whenever two-factor goes off by any path,
 * and when the password is reset or changed, so no old browser can skip a later challenge.
 */
export async function forgetTrustedDevices(db: Executor, userId: string) {
  await db
    .delete(verifications)
    .where(and(eq(verifications.value, userId), like(verifications.identifier, "trust-device-%")));
}
