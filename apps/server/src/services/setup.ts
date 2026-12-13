import { d, safeWorkspaceSlug, workspacePresetModules, type SetupInput } from "@knotworking/core";
import {
  addWorkspaceMember,
  createPasswordUser,
  createTeamWithWorkflow,
  documents,
  users,
  workspaces,
  type Database,
} from "@knotworking/db";
import { sql } from "drizzle-orm";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "../errors";

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export async function needsSetup(db: Database) {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(users);
  return (row?.n ?? 0) === 0;
}

/** Issue a fresh code for this process. Only the operator hint may go to stdout. */
export async function prepareSetup(db: Database, configured = process.env.SETUP_TOKEN) {
  if (!(await needsSetup(db))) return;
  if (configured?.trim()) {
    return { token: configured.trim(), hint: "Open /setup and enter your configured SETUP_TOKEN." };
  }

  // A new private directory on every start avoids predictable paths and stale secrets.
  const dir = await mkdtemp(join(tmpdir(), "knotworking-setup-"));
  const path = join(dir, "code");
  const token = randomBytes(24).toString("base64url");
  let removed = false;
  const dispose = async () => {
    if (removed) return;
    try {
      await rm(dir, { recursive: true, force: true });
      removed = true;
    } catch {
      // Setup may already have committed. Never turn that success into an HTTP error.
      console.error("Could not remove the temporary setup file. Remove it from the API host.");
    }
  };
  try {
    await writeFile(path, token + "\n", { mode: 0o600, flag: "wx" });
  } catch {
    await dispose();
    throw new Error(
      "Could not write the private setup code file. Check the temporary directory or supply SETUP_TOKEN.",
    );
  }
  return { token, hint: `Open /setup. Setup code file (API host): ${path}`, dispose };
}

/** URL slug for a workspace name; never one of the reserved top-level routes (`api`, `mcp`, …). */
export const slugify = (name: string) =>
  safeWorkspaceSlug(
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "workspace",
  );

/**
 * First run on a fresh install: creates the workspace, its owner account, a
 * starter team and a welcome doc. Only allowed while there are no users.
 */
export async function runSetup(db: Database, input: SetupInput, setupToken: string | undefined) {
  if (!setupToken) {
    throw new ApiError(
      403,
      "setup_locked",
      "Setup is locked. If this is a fresh installation, ask the server operator to restart the API.",
    );
  }
  if (!safeEqual(input.token.trim(), setupToken)) {
    throw new ApiError(
      403,
      "bad_setup_token",
      "That setup code isn't right. Ask the server operator for the current code.",
    );
  }
  return db.transaction(async (tx) => {
    // Serialise concurrent setup attempts so only the first one can succeed.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('knotworking:first-run-setup'))`);
    const [count] = await tx.select({ n: sql<number>`count(*)::int` }).from(users);
    if ((count?.n ?? 0) > 0)
      throw new ApiError(409, "already_set_up", "Knotworking is already set up — sign in instead");

    const owner = await createPasswordUser(tx, input);
    const selected = workspacePresetModules(input.preset ?? "food_manufacturing");
    const [workspace] = await tx
      .insert(workspaces)
      .values({
        name: input.workspaceName.trim(),
        slug: slugify(input.workspaceName),
        icon: "🚀",
        enabledModules: selected === null ? null : [...selected],
      })
      .returning();
    await addWorkspaceMember(tx, workspace!.id, owner.id, "owner");
    await createTeamWithWorkflow(tx, {
      workspaceId: workspace!.id,
      key: "GEN",
      name: "General",
      icon: "✨",
      color: "purple",
      memberIds: [owner.id],
    });
    await tx.insert(documents).values({
      workspaceId: workspace!.id,
      title: "Welcome to Knotworking",
      icon: "👋",
      sortOrder: "a0",
      creatorId: owner.id,
      lastEditedById: owner.id,
      content: d.doc(
        d.p("This is your team's wiki. Write docs, plans and meeting notes here."),
        d.h(2, "Getting started"),
        d.tasks(
          ["Invite your teammates from Settings → Members", false],
          ["Create your first task", false],
          ["Add a team for each group that tracks work", false],
        ),
      ),
    });
    return { workspaceSlug: workspace!.slug, email: owner.email };
  });
}
