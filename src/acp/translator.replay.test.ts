import { expect, it, vi } from "vitest";
import { readSessionReplayChunks } from "./translator.replay.js";
import { createAcpGateway } from "./translator.test-helpers.js";

it("replays user and assistant text without unsupported roles, empty text, or non-text content", async () => {
  const gateway = createAcpGateway(
    vi.fn().mockResolvedValue({
      messages: [
        { role: "user", content: "Question" },
        { role: "system", content: "ignore" },
        { role: "assistant", content: "" },
        { role: "assistant", content: [{ type: "image", image: "skip" }, null, []] },
        { role: "assistant", content: "Draft." },
        { role: "assistant", content: "Reading.", excludeFromContext: true, endTurn: false },
        { role: "assistant", content: "Answer" },
      ],
    }),
  );
  expect(await readSessionReplayChunks(gateway, "session")).toEqual([
    { sessionUpdate: "user_message_chunk", text: "Question", messageId: "openclaw-replay-1" },
    { sessionUpdate: "agent_message_chunk", text: "Draft.", messageId: "openclaw-replay-2" },
    { sessionUpdate: "agent_message_chunk", text: "\n\nReading.", messageId: "openclaw-replay-3" },
    { sessionUpdate: "agent_message_chunk", text: "\n\nAnswer", messageId: "openclaw-replay-4" },
  ]);
});

it("keeps paragraph boundaries for recovered CLI commentary on session load", async () => {
  const gateway = createAcpGateway(
    vi.fn().mockResolvedValue({
      messages: [
        { role: "assistant", content: "First." },
        {
          role: "assistant",
          content: "Reading.",
          __openclaw: { runId: "run" },
          openclawStreamFallback: { source: "segment", itemId: "cli-assistant:run:narration:8" },
        },
        { role: "assistant", content: "Last." },
      ],
    }),
  );
  expect((await readSessionReplayChunks(gateway, "session")).map((chunk) => chunk.text)).toEqual([
    "First.",
    "\n\nReading.",
    "\n\nLast.",
  ]);
});

it.each([true, false])(
  "preserves narration after fetching truncated text (segment marker: %s)",
  async (segment) => {
    const itemId = "cli-assistant:run:narration:8";
    const request = vi.fn().mockImplementation(async (method: string) =>
      method === "chat.message.get"
        ? { ok: true, message: { role: "assistant", content: "Reading." } }
        : {
            sessionId: "session-id",
            messages: [
              { role: "assistant", content: "First." },
              {
                role: "assistant",
                content: "Read…",
                __openclaw: {
                  id: "note",
                  runId: "run",
                  truncated: true,
                  idempotencyKey: segment ? undefined : itemId,
                },
                openclawStreamFallback: segment ? { source: "segment", itemId } : undefined,
              },
              { role: "assistant", content: "Last." },
            ],
          },
    );
    const chunks = await readSessionReplayChunks(createAcpGateway(request), "session");
    expect(request.mock.calls[1]?.[0]).toBe("chat.message.get");
    expect(chunks.map((chunk) => chunk.text)).toEqual(["First.", "\n\nReading.", "\n\nLast."]);
  },
);

it("replays an oversized legacy preview and the surrounding ID-less messages", async () => {
  const gateway = createAcpGateway(
    vi.fn().mockResolvedValue({
      messages: [
        { role: "user", content: "Question" },
        {
          role: "user",
          content: [{ type: "text", text: "[chat.history omitted: message too large]" }],
          __openclaw: { truncated: true },
        },
        { role: "assistant", content: "Answer" },
      ],
    }),
  );
  expect(await readSessionReplayChunks(gateway, "session")).toEqual([
    { sessionUpdate: "user_message_chunk", text: "Question", messageId: "openclaw-replay-1" },
    {
      sessionUpdate: "user_message_chunk",
      text: "[chat.history omitted: message too large]",
      messageId: "openclaw-replay-2",
    },
    { sessionUpdate: "agent_message_chunk", text: "Answer", messageId: "openclaw-replay-3" },
  ]);
});

it("keeps consecutive user prompts separate when a failed run replays nothing between them", async () => {
  const gateway = createAcpGateway(
    vi.fn().mockResolvedValue({
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "Retry me" }],
          __openclaw: { id: "failed-prompt" },
        },
        { role: "custom", content: "run-failed-before-reply" },
        { role: "assistant", content: [] },
        {
          role: "user",
          content: [
            { type: "text", text: "Retry me" },
            { type: "text", text: " (again)" },
          ],
          __openclaw: { id: "resent-prompt" },
        },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Working" },
            { type: "text", text: "Done" },
          ],
          __openclaw: { id: "answer" },
        },
      ],
    }),
  );
  expect(await readSessionReplayChunks(gateway, "session")).toEqual([
    { sessionUpdate: "user_message_chunk", text: "Retry me", messageId: "failed-prompt" },
    { sessionUpdate: "user_message_chunk", text: "Retry me", messageId: "resent-prompt" },
    { sessionUpdate: "user_message_chunk", text: " (again)", messageId: "resent-prompt" },
    { sessionUpdate: "agent_thought_chunk", text: "Working", messageId: "answer" },
    { sessionUpdate: "agent_message_chunk", text: "Done", messageId: "answer" },
  ]);
});

it("assigns the same legacy fallback IDs regardless of history page layout", async () => {
  const single = createAcpGateway(
    vi.fn().mockResolvedValue({
      messages: [
        { role: "user", content: "First" },
        { role: "user", content: "Second", __openclaw: { seq: 7 } },
        { role: "user", content: "Third" },
      ],
    }),
  );
  const paged = createAcpGateway(
    vi.fn().mockImplementation((_method, params) =>
      params?.cursor === "earlier"
        ? {
            messages: [
              { role: "user", content: "First" },
              { role: "user", content: "Second", __openclaw: { seq: 7 } },
            ],
          }
        : { messages: [{ role: "user", content: "Third" }], olderCursor: "earlier" },
    ),
  );
  const expected = [
    { sessionUpdate: "user_message_chunk", text: "First", messageId: "openclaw-replay-1" },
    { sessionUpdate: "user_message_chunk", text: "Second", messageId: "openclaw-replay-seq-7" },
    { sessionUpdate: "user_message_chunk", text: "Third", messageId: "openclaw-replay-2" },
  ];
  expect(await readSessionReplayChunks(single, "session")).toEqual(expected);
  expect(await readSessionReplayChunks(paged, "session")).toEqual(expected);
});

it("keeps generated fallback IDs distinct from stored transcript IDs", async () => {
  const gateway = createAcpGateway(
    vi.fn().mockResolvedValue({
      messages: [
        {
          role: "user",
          content: "Stored pending",
          __openclaw: { id: "openclaw-replay-pending-1" },
        },
        { role: "user", content: "Stored positional", __openclaw: { id: "openclaw-replay-1" } },
        { role: "user", content: "Stored seq", __openclaw: { id: "openclaw-replay-seq-2" } },
        { role: "user", content: "Legacy" },
        { role: "user", content: "Legacy seq", __openclaw: { seq: 2 } },
      ],
    }),
  );
  const replay = await readSessionReplayChunks(gateway, "session");
  expect(replay.map((chunk) => chunk.messageId)).toEqual([
    "openclaw-replay-pending-1",
    "openclaw-replay-1",
    "openclaw-replay-seq-2",
    "openclaw-replay-2",
    "openclaw-replay-seq-2-2",
  ]);
  expect(new Set(replay.map((chunk) => chunk.messageId)).size).toBe(replay.length);
});

it.each([
  [undefined, false],
  [undefined, true],
  ["earlier", false],
  ["earlier", true],
] as const)(
  "replays every offset page (initial cursor %s, older message changed %s)",
  async (initialCursor, changed) => {
    const page = (content: string, nextOffset?: number, olderCursor?: string) => ({
      messages: [{ role: "user", content }],
      hasMore: nextOffset !== undefined,
      nextOffset,
      olderCursor,
    });
    let oldest = "Oldest";
    let readTime = 0;
    const request = vi.fn().mockImplementation((method, { offset = 0, cursor }) => {
      if (method === "chat.message.get") {
        return { ok: true, message: { role: "user", content: "Newest" } };
      }
      if (cursor) {
        return { ...page("Middle"), hasMore: true };
      }
      if (offset === 0) {
        const timestamp = ++readTime;
        const marker = { role: "system", __openclaw: { kind: "compaction" }, timestamp };
        const reference = {
          role: "user",
          __openclaw: { id: "newest", truncated: true },
          timestamp,
        };
        return {
          messages: [reference, marker],
          hasMore: true,
          nextOffset: 1,
          olderCursor: initialCursor,
        };
      }
      if (offset === 1) {
        return page("Middle", 2, "older");
      }
      const result = page(oldest);
      if (changed) {
        oldest = "Replacement";
      }
      return result;
    });
    const replay = readSessionReplayChunks(createAcpGateway(request), "session");
    if (changed) {
      await expect(replay).rejects.toThrow(/confirm the replay window/);
    } else {
      expect((await replay).map((chunk) => chunk.text)).toEqual(["Oldest", "Middle", "Newest"]);
    }
  },
);
