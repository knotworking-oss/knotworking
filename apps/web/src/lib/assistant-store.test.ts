import { describe, expect, it } from "vitest";
import {
  appendPage,
  applyStreamMessage,
  refreshPages,
  type AssistantConversation,
  type AssistantMessage,
} from "./assistant-store";

const reply: AssistantMessage = {
  id: "m1",
  role: "assistant",
  text: null,
  parts: [],
  status: "running",
  error: null,
  createdAt: "2026-01-01T00:00:00Z",
};

const chat = (id: string, minute: number): AssistantConversation => ({
  id,
  title: id,
  provider: "claude",
  model: null,
  updatedAt: `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
});
const idsOf = (pages: { conversations: AssistantConversation[] }) => pages.conversations.map((c) => c.id);

describe("chat list pages", () => {
  const loaded = {
    conversations: [chat("d", 40), chat("c", 30), chat("b", 20), chat("a", 10)],
    nextCursor: "older",
  };

  it("adds an older page once, without repeating a chat", () => {
    const next = appendPage(loaded, { conversations: [chat("a", 10), chat("z", 5)], nextCursor: null });
    expect(idsOf(next)).toEqual(["d", "c", "b", "a", "z"]);
    expect(next.nextCursor).toBeNull();
  });

  it("starts again when chats added elsewhere may lie between the fresh page and the loaded ones", () => {
    const fresh = { conversations: [chat("y", 59), chat("x", 58)], nextCursor: "after-x" };
    expect(refreshPages(loaded, fresh)).toEqual(fresh);
  });

  it("keeps older pages when the first is refreshed, moving a chat that was just used", () => {
    const next = refreshPages(loaded, {
      conversations: [chat("a", 50), chat("d", 40)],
      nextCursor: "after-d",
    });
    expect(idsOf(next)).toEqual(["a", "d", "c", "b"]);
    expect(next.nextCursor).toBe("older");
  });

  it("drops a chat deleted elsewhere from the refreshed page, and everything when none are left", () => {
    const next = refreshPages(loaded, {
      conversations: [chat("d", 40), chat("b", 20)],
      nextCursor: "after-b",
    });
    expect(idsOf(next)).toEqual(["d", "b", "a"]);
    expect(refreshPages(loaded, { conversations: [], nextCursor: null })).toEqual({
      conversations: [],
      nextCursor: null,
    });
  });
});

describe("chat list pages with equal times", () => {
  it("doesn't bring back a deleted chat that shares its time with the fresh page's last one", () => {
    const loaded = {
      conversations: [chat("d", 40), chat("c", 30), chat("b", 30), chat("a", 10)],
      nextCursor: "older",
    };
    const fresh = { conversations: [chat("d", 40), chat("b", 30)], nextCursor: "after-b" };
    expect(idsOf(refreshPages(loaded, fresh))).toEqual(["d", "b", "a"]);
  });
});

describe("applyStreamMessage", () => {
  it("folds events into the matching reply and ends it", () => {
    let messages = [reply];
    messages = applyStreamMessage(messages, {
      type: "event",
      conversationId: "c",
      messageId: "m1",
      event: { type: "text_delta", text: "Hi" },
    });
    expect(messages[0]!.parts).toEqual([{ type: "text", text: "Hi", streaming: true }]);
    messages = applyStreamMessage(messages, {
      type: "ended",
      conversationId: "c",
      messageId: "m1",
      status: "cancelled",
    });
    expect(messages[0]).toMatchObject({ status: "cancelled", parts: [{ type: "text", text: "Hi" }] });
  });

  it("ignores other messages", () => {
    const messages = [reply];
    expect(
      applyStreamMessage(messages, {
        type: "event",
        conversationId: "c",
        messageId: "x",
        event: { type: "done" },
      }),
    ).toBe(messages);
  });
});
