import { newId } from "@knotworking/core";
import { createDb, migrateDb, users, workspaceMembers, workspaces } from "@knotworking/db";
import { eq, inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { CurrentWorkspace } from "./env";
import { changeRole } from "./services/members";

describe.skipIf(!process.env.TEST_POSTGRES_URL)("workspace ownership on Postgres", () => {
  it("keeps one active owner when two owners step down concurrently", async () => {
    const first = createDb(process.env.TEST_POSTGRES_URL);
    const second = createDb(process.env.TEST_POSTGRES_URL);
    const workspaceId = newId();
    const userIds = [newId(), newId()];
    const workspace = { id: workspaceId, role: "owner" } as CurrentWorkspace;
    try {
      await migrateDb(first);
      await first.db
        .insert(users)
        .values(userIds.map((id) => ({ id, email: `${id}@example.test`, name: "Owner" })));
      await first.db
        .insert(workspaces)
        .values({ id: workspaceId, slug: `owners-${workspaceId}`, name: "Ownership test" });
      await first.db
        .insert(workspaceMembers)
        .values(userIds.map((userId) => ({ workspaceId, userId, role: "owner" as const })));

      const changes = await Promise.allSettled(
        [first, second].map(({ db }, index) => {
          const userId = userIds[index]!;
          return changeRole(db, { ...workspace, userId }, userId, "admin");
        }),
      );

      expect(changes.map((change) => change.status).sort()).toEqual(["fulfilled", "rejected"]);
      const rejected = changes.find((change) => change.status === "rejected");
      expect(rejected?.reason).toMatchObject({ code: "last_owner" });
      const members = await first.db
        .select({ role: workspaceMembers.role, deletedAt: workspaceMembers.deletedAt })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.workspaceId, workspaceId));
      expect(members.filter((member) => member.role === "owner" && !member.deletedAt)).toHaveLength(1);
    } finally {
      try {
        await first.db.delete(workspaces).where(eq(workspaces.id, workspaceId));
        await first.db.delete(users).where(inArray(users.id, userIds));
      } finally {
        await second.close();
        await first.close();
      }
    }
  }, 30_000);
});
