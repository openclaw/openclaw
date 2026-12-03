import "../../test-utils/prepare-compiled-subprocesses.js";
import { expect, it, vi } from "vitest";
import { createSessionsHistoryTool } from "./sessions-history-tool.js";
import { readHistoryDetails, readMessageId } from "./sessions-history-tool.test-support.js";

const historyDetails = (messages: unknown[], truncated = false, extra = {}) => ({
  sessionKey: "main",
  messages,
  truncated,
  droppedMessages: truncated,
  contentTruncated: false,
  contentRedacted: false,
  bytes: Buffer.byteLength(JSON.stringify(messages)),
  ...extra,
});

it("sessions_history serializes each message once while returning a 512-message anchored window", async () => {
  const messages = Array.from({ length: 512 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `入口 🦊 "message ${index}"\n`,
    __openclaw: { id: `budget-${index}`, seq: index + 1 },
  }));
  const ids = new Set(messages.map((message) => readMessageId(message)));
  const tool = createSessionsHistoryTool({
    config: {},
    callGateway: async <T>() => ({ messages, totalMessages: messages.length }) as T,
  });
  const stringify = JSON.stringify;
  const originalMessages = stringify(messages);
  let serializedElements = 0;
  const spy = vi
    .spyOn(JSON, "stringify")
    .mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
      const [value] = args;
      if (
        Array.isArray(value) &&
        value.length > 0 &&
        value.every((message) => ids.has(readMessageId(message) ?? ""))
      ) {
        serializedElements += value.length;
      }
      return stringify(...args);
    });
  let result: Awaited<ReturnType<typeof tool.execute>>;
  try {
    result = await tool.execute("anchored-work-budget", {
      sessionKey: "main",
      limit: messages.length,
      messageId: "budget-256",
    });
  } finally {
    spy.mockRestore();
  }

  expect(readHistoryDetails(result).messages).toEqual(messages);
  expect(stringify(messages)).toBe(originalMessages);
  expect(serializedElements).toBe(messages.length);
});

it("re-reads an oversized anchor window and keeps the entire selected source row", async () => {
  const anchor = (id: string, blocks: number) => ({
    role: "assistant",
    content: Array.from({ length: blocks }, () => ({ type: "text", text: "x".repeat(4_000) })),
    __openclaw: { id, seq: 7 },
  });
  const siblings = [anchor("anchor", 8), anchor("sibling", 8)];
  const requests: unknown[] = [];
  const tool = createSessionsHistoryTool({
    config: {},
    callGateway: async <T>(request: { params?: unknown }) => {
      requests.push(request.params);
      const { limit } = request.params as { limit: number };
      return { messages: limit === 1 ? siblings : [...siblings, anchor("neighbor", 8)] } as T;
    },
  });
  const result = await tool.execute("anchored-budget", {
    sessionKey: "main",
    limit: 2,
    messageId: "anchor",
  });
  expect(requests).toEqual([
    expect.objectContaining({ messageId: "anchor", limit: 2 }),
    expect.objectContaining({ messageId: "anchor", limit: 1 }),
  ]);
  expect(result.details).toEqual(historyDetails(siblings, true));
});

it("retains every anchor reference when its minimum source window exceeds the hard cap", async () => {
  const messages = ["anchor", "sibling"].map((id) => ({
    role: "assistant",
    timestamp: 42,
    content: Array.from({ length: 12 }, () => ({ type: "text", text: "x".repeat(4_000) })),
    __openclaw: { id, seq: 7 },
  }));
  const tool = createSessionsHistoryTool({
    config: {},
    callGateway: async <T>() => ({ messages }) as T,
  });
  const result = await tool.execute("anchored-budget", {
    sessionKey: "main",
    limit: 1,
    messageId: "anchor",
  });
  expect(result.details).toMatchObject({
    truncated: true,
    droppedMessages: true,
    contentTruncated: true,
    messages: messages.map(({ role, timestamp, __openclaw }) => ({
      role,
      timestamp,
      content: "[sessions_history omitted: message too large]",
      __openclaw: { ...__openclaw, truncated: true },
    })),
  });
  expect(readHistoryDetails(result).bytes).toBeLessThanOrEqual(80 * 1024);
});
