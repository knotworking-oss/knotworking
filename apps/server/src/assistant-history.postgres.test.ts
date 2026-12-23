import { newId } from "@knotworking/core";
import {
  assistantConversations,
  assistantMessages,
  assistantTurns,
  createDb,
  migrateDb,
  users,
  workspaces,
} from "@knotworking/db";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { AssistantHub } from "./assistant-hub";
import { deleteAllConversations, startTurn } from "./services/assistant";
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
        assistantRetentionDays: 30,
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

  it.each(["ingest", "end"] as const)(
    "deletes a chat while its reply is written (%s), without deadlock",
    async (kind) => {
      const url = process.env.TEST_POSTGRES_URL;
      const [writer, deleter, gate] = [createDb(url), createDb(url), createDb(url)];
      const workspaceId = newId();
      const userId = newId();
      const hub = new AssistantHub(writer.db, { sweepMs: 0 });
      const db = gate.db;
      const waiting = async (n: number) => {
        await expect
          .poll(
            async () =>
              (
                await db
                  .select({ n: sql<number>`count(*)::int` })
                  .from(sql`pg_stat_activity`)
                  .where(sql`datname = current_database() and wait_event_type = 'Lock'`)
              )[0]!.n,
            { timeout: 10_000 },
          )
          .toBe(n);
      };
      try {
        await migrateDb(gate);
        await db.insert(users).values({ id: userId, name: "Synthetic", email: `${userId}@example.test` });
        await db
          .insert(workspaces)
          .values({ id: workspaceId, slug: `chats-${workspaceId.slice(-12)}`, name: "Chat deletion test" });
        const [chat] = await db
          .insert(assistantConversations)
          .values({ workspaceId, userId, title: "Synthetic" })
          .returning();
        const [reply] = await db
          .insert(assistantMessages)
          .values({ conversationId: chat!.id, role: "assistant", status: "running" })
          .returning();
        const turnId = newId();
        await hub.startTurn({
          turnId,
          conversationId: chat!.id,
          userId,
          workspaceId,
          messageId: reply!.id,
        });

        // Holding the owner's event lock stops the reply's write just before its event is inserted,
        // which is where it needs the chat row; the delete then queues up behind it.
        let writing!: Promise<boolean>;
        let deleting!: Promise<number>;
        await db.transaction(async (tx) => {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`assistant-events:${userId}`}, 0))`,
          );
          writing =
            kind === "ingest"
              ? hub.ingest(turnId, [{ type: "text_delta", text: "Hi" }])
              : hub.cancel(chat!.id);
          writing.catch(() => {});
          await waiting(1);
          deleting = deleteAllConversations(deleter.db, workspaceId, userId);
          deleting.catch(() => {});
          await waiting(2);
        });
        expect(await Promise.allSettled([writing, deleting])).toEqual([
          { status: "fulfilled", value: true },
          { status: "fulfilled", value: 1 },
        ]);
        expect(await db.select().from(assistantTurns).where(eq(assistantTurns.id, turnId))).toEqual([]);
        // The process still generating the reply is told to stop.
        expect(await hub.ingest(turnId, [{ type: "text_delta", text: "more" }])).toBe(false);
      } finally {
        hub.stop();
        await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
        await db.delete(users).where(eq(users.id, userId));
        await Promise.all([writer.close(), deleter.close(), gate.close()]);
      }
    },
    60_000,
  );
});
