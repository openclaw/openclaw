// @vitest-environment node
import { describe, expect, it } from "vitest";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { buildChatItems, type BuildChatItemsProps } from "./chat-thread-build.ts";

const text = (value: string) => ({ type: "text", text: value });
const send = (id: string, message: string) => ({
  type: "toolCall",
  id,
  name: "sessions_send",
  arguments: { sessionKey: "agent:peer:main", message },
});
const mixed = {
  role: "assistant",
  runId: "run",
  timestamp: 100,
  content: [
    text("Before the sends"),
    send("first", "First outgoing message"),
    text("Between the sends"),
    send("second", "Second outgoing message"),
    text("After the sends"),
  ],
};

function conversation(overrides: Partial<BuildChatItemsProps> = {}) {
  return buildChatItems({
    paneId: "session-send-order",
    sessionKey: "agent:main:main",
    messages: [mixed],
    toolMessages: [],
    streamSegments: [],
    stream: null,
    streamStartedAt: null,
    showToolCalls: true,
    searchOpen: Boolean(overrides.searchQuery),
    ...overrides,
  }).flatMap((item) =>
    item.kind === "group"
      ? item.messages.flatMap(({ message }) => {
          const body = extractTextCached(message);
          return body ? [{ text: body, outgoing: Boolean(item.sessionTarget) }] : [];
        })
      : [],
  );
}

describe("outgoing session message chronology", () => {
  it.each([true, false])("keeps mixed content ordered with diagnostics %s", (showToolCalls) => {
    expect(conversation({ showToolCalls })).toEqual([
      { text: "Before the sends", outgoing: false },
      { text: "First outgoing message", outgoing: true },
      { text: "Between the sends", outgoing: false },
      { text: "Second outgoing message", outgoing: true },
      { text: "After the sends", outgoing: false },
    ]);
  });

  it.each([true, false])("deduplicates live/history calls with diagnostics %s", (showToolCalls) => {
    const history = conversation({ showToolCalls });
    const toolMessages = [
      {
        ...mixed,
        content: [
          send("first", "First outgoing message"),
          send("second", "Second outgoing message"),
        ],
        __openclawToolStreamLive: true,
      },
    ];
    expect(conversation({ messages: [], toolMessages, showToolCalls })).toEqual(
      history.filter((item) => item.outgoing),
    );
    expect(conversation({ toolMessages, showToolCalls })).toEqual(history);
    expect(conversation({ toolMessages, showToolCalls, searchQuery: "Second outgoing" })).toEqual([
      { text: "Second outgoing message", outgoing: true },
    ]);
  });

  it("searches outgoing text independently of the source message", () => {
    expect(conversation({ searchQuery: "Second outgoing" })).toEqual([
      { text: "Second outgoing message", outgoing: true },
    ]);
    expect(
      conversation({ searchQuery: "Before the sends" }).filter((item) => item.outgoing),
    ).toEqual([]);
  });
});
