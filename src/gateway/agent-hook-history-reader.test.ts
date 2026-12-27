import { expect, it, vi } from "vitest";
import type { PluginHookAgentContext } from "../plugins/hook-agent-context.types.js";

const transcript = Array.from({ length: 23 }, (_, index) => ({
  role: "user",
  content: index === 7 ? "x".repeat(4096) : `m${index}`,
}));

vi.mock("../config/sessions/session-actor-transcript-read.js", () => ({
  captureSessionActorTranscriptRead: () => undefined,
}));
vi.mock("../config/sessions/session-cold-storage.js", () => ({
  restoreSessionColdTranscript: async () => undefined,
}));
vi.mock("../config/sessions/session-accessor.js", () => ({
  waitForSessionTranscriptProjection: async () => undefined,
}));
vi.mock("./session-transcript-readers.js", () => ({
  readSessionTranscriptBoundedMessageTailPageAsync: async (
    _scope: unknown,
    options: { maxMessages: number; maxBytes: number; offset: number },
  ) => {
    const end = transcript.length - options.offset;
    const range = transcript.slice(Math.max(0, end - options.maxMessages), end);
    let bytes = 0;
    let contiguous: number | undefined;
    const selected: typeof range = [];
    for (let index = range.length - 1; index >= 0; index -= 1) {
      const size = JSON.stringify(range[index]).length;
      if (bytes + size > options.maxBytes) {
        contiguous ??= selected.length;
        continue;
      }
      bytes += size;
      selected.unshift(range[index]!);
    }
    return {
      events: selected.map((message) => ({ event: { type: "message", message } })),
      newestContiguousEventCount: contiguous ?? selected.length,
      scannedMessages: range.length,
      totalMessages: transcript.length,
    };
  },
}));

const { agentHookHistoryContextField } = await import("./agent-hook-history-reader.js");
const { projectAgentHookHistoryContext } = await import("../plugins/agent-hook-history.js");

it("walks the whole history oldest-first per page without gaps, skipping only oversized messages", async () => {
  const target = {
    agentId: "main",
    sessionId: "session",
    sessionKey: "agent:main:main",
    storePath: "/tmp/sessions.json",
  };
  const context: PluginHookAgentContext = {
    sessionKey: target.sessionKey,
    ...agentHookHistoryContextField(target),
  };
  const { history: source } = projectAgentHookHistoryContext(
    "agent_end",
    { conversationAccessAllowed: true },
    context,
  ).context;
  if (!source?.available) {
    throw new Error("history reader missing");
  }
  const read: unknown[] = [];
  const skipped: number[] = [];
  let before: number | undefined = 0;
  while (before !== undefined) {
    const page = await source.readPage({ before, maxMessages: 5, maxBytes: 1024 });
    read.unshift(...page.messages);
    if (page.skippedOversized) {
      skipped.push(before);
    }
    before = page.nextBefore;
  }
  expect(read).toEqual(transcript.filter((_, index) => index !== 7));
  expect(skipped).toEqual([transcript.length - 8]);
});
