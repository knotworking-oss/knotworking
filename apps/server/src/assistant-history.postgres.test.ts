import { newId } from "@knotworking/core";
import {
  assistantConversations,
  assistantMessages,
  createDb,
  migrateDb,
  users,
  workspaces,
} from "@knotworking/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { startTurn } from "./services/assistant";
import { runPrivacyMaintenance } from "./services/privacy-maintenance";

/** Two connection pools on one database, which PGlite's single session can't show. */
describe.skipIf(!process.env.TEST_POSTGRES_URL)("assistant chat retention on Postgres", () => {
  it("leaves a chat alone while its owner is sending a prompt in it", async () => {
    const first = createDb(process.env.TEST_POSTGRES_URL);
    const second = createDb(process.env.TEST_POSTGRES_URL);
    const workspaceId = newId();
    const userId = newId();
    try {
      await migrateDb(first);
      const db = first.db;
      await db.insert(users).values({ id: userId, name: "Synthetic", email: `${userId}@example.test` });
      await db.insert(workspaces).values({
        id: workspaceId,
        slug: `chats-${workspaceId.slice(-12)}`,
        name: "Chat retention test",
        assistantRetentionMonths: 1,
      });
      const old = new Date(Date.now() - 100 * 86_400_000);
      const chat = async () =>
        (
          await db
            .insert(assistantConversations)
            .values({ workspaceId, userId, title: "Synthetic", updatedAt: old })
            .returning()
        )[0]!;
      const [used, unused] = [await chat(), await chat()];

      // The worker runs while the prompt's transaction is still open on another connection.
      await startTurn(second.db, used, "Synthetic prompt", null, async () => {
        const report = await runPrivacyMaintenance(db, { workspaceId });
        expect(report).toMatchObject({ assistantChats: 1, failed: 0 });
      });

      const left = await db
        .select()
        .from(assistantConversations)
        .where(eq(assistantConversations.workspaceId, workspaceId));
      expect(left.map((c) => c.id)).toEqual([used.id]);
      expect(left.map((c) => c.id)).not.toContain(unused.id);
      expect(
        await db.select().from(assistantMessages).where(eq(assistantMessages.conversationId, used.id)),
      ).toHaveLength(2);
      expect(await runPrivacyMaintenance(db, { workspaceId })).toMatchObject({ assistantChats: 0 });
    } finally {
      await first.db.delete(workspaces).where(eq(workspaces.id, workspaceId));
      await first.db.delete(users).where(eq(users.id, userId));
      await Promise.all([first.close(), second.close()]);
    }
  }, 60_000);
});
