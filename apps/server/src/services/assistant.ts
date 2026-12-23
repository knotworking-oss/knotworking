import {
  assistantTitleFrom,
  type AssistantConversationListQuery,
  type AssistantContext,
  type AssistantProvider,
  type AssistantReply,
} from "@knotworking/core";
import {
  assistantConversations,
  assistantMessages,
  workspaces,
  type Database,
  type Executor,
  type Transaction,
} from "@knotworking/db";
import { and, asc, count, desc, eq, gte, sql } from "drizzle-orm";
import { notFound } from "../errors";

/**
 * The assistant's conversations and messages. All personal, so writes go straight to the tables
 * and never to the sync log (like the API token audit). Provider keys are in `assistant-keys.ts`;
 * the agent loop is in `assistant-turn.ts`. See docs/assistant.md.
 */

// ─── Conversations ───────────────────────────────────────────────────────────

type ConversationRow = typeof assistantConversations.$inferSelect;
type MessageRow = typeof assistantMessages.$inferSelect;

export const conversationView = (c: ConversationRow) => ({
  id: c.id,
  title: c.title,
  provider: c.provider,
  model: c.model,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

export const messageView = (m: MessageRow) => ({
  id: m.id,
  role: m.role,
  text: m.text,
  parts: m.parts,
  status: m.status,
  error: m.error,
  context: m.context,
  createdAt: m.createdAt,
});
export type AssistantMessageView = ReturnType<typeof messageView>;

/**
 * Chats last used before this instant are past the workspace's `assistantRetentionDays`; null when
 * it keeps them. Privacy maintenance deletes them; until it has run, the reads below treat them as gone.
 */
export async function assistantChatCutoff(db: Executor, workspaceId: string, now = new Date()) {
  const [row] = await db
    .select({ days: workspaces.assistantRetentionDays })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  return row?.days ? new Date(now.getTime() - row.days * 86_400_000) : null;
}

/** The caller's own chats in this workspace that have not expired. */
async function ownChats(db: Executor, workspaceId: string, userId: string) {
  const cutoff = await assistantChatCutoff(db, workspaceId);
  return and(
    eq(assistantConversations.workspaceId, workspaceId),
    eq(assistantConversations.userId, userId),
    cutoff ? gte(assistantConversations.updatedAt, cutoff) : undefined,
  );
}

/**
 * The caller's chats, last used first, a page at a time. `nextCursor` is null on the last page and
 * `total` counts every page. The cursor carries microseconds, which a JS date would drop.
 */
export async function listConversations(
  db: Database,
  workspaceId: string,
  userId: string,
  { limit, cursor }: AssistantConversationListQuery,
) {
  const { updatedAt, id } = assistantConversations;
  const own = await ownChats(db, workspaceId, userId);
  const rows = await db
    .select({
      chat: assistantConversations,
      at: sql<string>`to_char(${updatedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(assistantConversations)
    .where(
      and(
        own,
        cursor ? sql`(${updatedAt}, ${id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : undefined,
      ),
    )
    .orderBy(desc(updatedAt), desc(id))
    .limit(limit + 1);
  const [all] = await db.select({ n: count() }).from(assistantConversations).where(own);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    conversations: page.map((r) => conversationView(r.chat)),
    nextCursor: rows.length > limit && last ? `${last.at}_${last.chat.id}` : null,
    total: all?.n ?? 0,
  };
}

/** One of the caller's own conversations; anyone else's, or an expired one, is a 404. */
export async function getConversationRow(db: Database, workspaceId: string, userId: string, id: string) {
  const [row] = await db
    .select()
    .from(assistantConversations)
    .where(and(eq(assistantConversations.id, id), await ownChats(db, workspaceId, userId)));
  if (!row) throw notFound("Conversation");
  return row;
}

export async function listMessages(db: Database, conversationId: string) {
  const rows = await db
    .select()
    .from(assistantMessages)
    .where(eq(assistantMessages.conversationId, conversationId))
    .orderBy(asc(assistantMessages.createdAt), asc(assistantMessages.id));
  return rows.map(messageView);
}

export async function createConversation(
  db: Database,
  workspaceId: string,
  userId: string,
  input: { id?: string; title?: string; provider: AssistantProvider; model?: string | null },
) {
  const [row] = await db
    .insert(assistantConversations)
    .values({
      ...(input.id ? { id: input.id } : {}),
      workspaceId,
      userId,
      title: input.title ?? "New chat",
      provider: input.provider,
      model: input.model ?? null,
    })
    .returning();
  return conversationView(row!);
}

export async function updateConversation(
  db: Database,
  row: ConversationRow,
  input: { title?: string; provider?: AssistantProvider; model?: string | null },
) {
  const [updated] = await db
    .update(assistantConversations)
    .set({
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      updatedAt: new Date(),
    })
    .where(eq(assistantConversations.id, row.id))
    .returning();
  // Deleted, by its owner or by retention, since the caller read it.
  if (!updated) throw notFound("Conversation");
  return conversationView(updated);
}

export async function deleteConversation(db: Database, row: ConversationRow) {
  await db.delete(assistantConversations).where(eq(assistantConversations.id, row.id));
}

/**
 * Deletes every chat the caller has in this workspace, with its messages; nobody else's, and none
 * in their other workspaces. Returns how many went.
 */
export async function deleteAllConversations(db: Database, workspaceId: string, userId: string) {
  const deleted = await db
    .delete(assistantConversations)
    .where(
      and(eq(assistantConversations.workspaceId, workspaceId), eq(assistantConversations.userId, userId)),
    )
    .returning({ id: assistantConversations.id });
  return deleted.length;
}

/** Stores a prompt and the empty reply it starts. The first prompt also titles the conversation. */
export async function startTurn(
  db: Database,
  conversation: ConversationRow,
  text: string,
  context: AssistantContext | null,
  enqueue?: (tx: Transaction, reply: AssistantMessageView) => Promise<void>,
) {
  return db.transaction(async (tx) => {
    // Held until commit, so the chat can't be deleted (by its owner or by retention) halfway.
    const [held] = await tx
      .select({ id: assistantConversations.id })
      .from(assistantConversations)
      .where(eq(assistantConversations.id, conversation.id))
      .for("update");
    if (!held) throw notFound("Conversation");
    const now = new Date();
    const [prompt] = await tx
      .insert(assistantMessages)
      .values({ conversationId: conversation.id, role: "user", text, context, createdAt: now })
      .returning();
    // A millisecond later so the reply always sorts after its prompt.
    const later = new Date(now.getTime() + 1);
    const [reply] = await tx
      .insert(assistantMessages)
      .values({ conversationId: conversation.id, role: "assistant", status: "running", createdAt: later })
      .returning();
    const untitled = conversation.title === "New chat";
    await tx
      .update(assistantConversations)
      .set({ updatedAt: later, ...(untitled ? { title: assistantTitleFrom(text) } : {}) })
      .where(eq(assistantConversations.id, conversation.id));
    if (enqueue) await enqueue(tx, messageView(reply!));
    return { prompt: messageView(prompt!), reply: messageView(reply!) };
  });
}

export async function saveReply(db: Database, messageId: string, reply: AssistantReply) {
  await db
    .update(assistantMessages)
    .set({ parts: reply.parts, status: reply.status, error: reply.error ?? null, updatedAt: new Date() })
    .where(eq(assistantMessages.id, messageId));
}
