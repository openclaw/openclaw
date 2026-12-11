/* @vitest-environment jsdom */
import { describe, expect, it, vi } from "vitest";

const identityReads = vi.hoisted(() => ({ count: 0 }));

vi.mock("../../lib/chat/history-message-identity.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../lib/chat/history-message-identity.ts")>();
  return {
    ...actual,
    readChatThreadMessageIdentity: (message: unknown) => {
      identityReads.count += 1;
      return actual.readChatThreadMessageIdentity(message);
    },
  };
});

const { cacheChatSessionSnapshot, createChatDisplayFacts } = await import(
  "./session-message-cache.ts"
);

const MESSAGE_COUNT = 200;

function loadedHistory() {
  return Array.from({ length: MESSAGE_COUNT }, (_, index) => ({
    role: "assistant",
    content: `message ${index}`,
    __openclaw: { id: `message-${index}` },
  }));
}

describe("chat display row identity", () => {
  it("reads each loaded message identity once per snapshot, not once per row", () => {
    const cache = new Map();
    const target = { sessionKey: "agent:main:probe", assistantAgentId: "main" };
    cacheChatSessionSnapshot(cache, target, target, {
      messages: loadedHistory(),
      sessionId: "loaded",
      pagination: { hasMore: false },
    } as never);
    const facts = createChatDisplayFacts(cache, target, target);
    identityReads.count = 0;
    for (let index = 0; index < MESSAGE_COUNT; index += 1) {
      expect(facts.forRow(`message-${index}`)?.source).toBeTypeOf("object");
    }
    expect(identityReads.count).toBeLessThanOrEqual(MESSAGE_COUNT);
  });

  it("hands the same identity back for repeated reads of one row", () => {
    const cache = new Map();
    const target = { sessionKey: "agent:main:probe", assistantAgentId: "main" };
    cacheChatSessionSnapshot(cache, target, target, {
      messages: loadedHistory(),
      sessionId: "loaded",
      pagination: { hasMore: false },
    } as never);
    const facts = createChatDisplayFacts(cache, target, target);
    const first = facts.forRow("message-7")?.source;
    identityReads.count = 0;
    expect(facts.forRow("message-7")?.source).toBe(first);
    expect(identityReads.count).toBe(0);
  });

  it("gives different rows different identities", () => {
    const cache = new Map();
    const target = { sessionKey: "agent:main:probe", assistantAgentId: "main" };
    cacheChatSessionSnapshot(cache, target, target, {
      messages: loadedHistory(),
      sessionId: "loaded",
      pagination: { hasMore: false },
    } as never);
    const facts = createChatDisplayFacts(cache, target, target);
    expect(facts.forRow("message-1")?.source).not.toBe(facts.forRow("message-2")?.source);
  });
});
