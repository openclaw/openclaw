import { expectDefined } from "@openclaw/normalization-core";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as historyBudget from "../../gateway/chat-history-budget.js";
import * as historyPages from "../../gateway/server-methods/chat-history-pages.js";
import { readChatHistoryMessageId } from "../../gateway/session-history-tail.js";
import { createSessionRowProjection } from "../../gateway/session-row-projection.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  bindEmbeddedSessionRowProjection,
  createEmbeddedCallGateway,
} from "./embedded-gateway-stub.js";
import { createSessionsHistoryTool } from "./sessions-history-tool.js";
import { createSessionsSearchTool } from "./sessions-search-tool.js";

const config: OpenClawConfig = {
  agents: { entries: { main: {}, work: {} } },
  tools: { sessions: { visibility: "agent" } },
};
const scope = {
  agentId: "work",
  sessionKey: "agent:work:recall",
  sessionId: "recall-session",
};
const selector = { sessionKey: scope.sessionKey, sessionId: scope.sessionId, messageId: "old" };
const callGateway = createEmbeddedCallGateway();

function toolsFor(cfg = config, sandboxed = false) {
  const opts = {
    config: cfg,
    agentId: scope.agentId,
    requesterAgentIdOverride: scope.agentId,
    agentSessionKey: "agent:work:main",
    sandboxed,
    callGateway,
  };
  return { search: createSessionsSearchTool(opts), history: createSessionsHistoryTool(opts) };
}

async function history(params: Record<string, unknown>) {
  const result = await toolsFor().history.execute("recall", params);
  return result.details as { messages: unknown[] };
}
function messageIds(result: { messages: unknown[] }) {
  return result.messages.map(readChatHistoryMessageId);
}
function gatewayHistory(params: Record<string, unknown>) {
  return callGateway<{ messages: unknown[] }>({ method: "chat.history", params });
}
function append(
  eventId: string,
  message: Parameters<typeof appendTranscriptMessage>[1]["message"],
  target = scope,
) {
  return appendTranscriptMessage(target, { eventId, message });
}

describe("embedded session history anchors", () => {
  let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
  let projection: Awaited<ReturnType<typeof createSessionRowProjection>> | undefined;
  let unbindProjection: (() => void) | undefined;
  beforeEach(async () => {
    projection = undefined;
    unbindProjection = undefined;
    state = await createOpenClawTestState({ prefix: "embedded-anchor-test-" });
    setRuntimeConfigSnapshot(config);
    replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: Date.now() });
    for (const [index, id] of ["old", "middle", "newest"].entries()) {
      await append(id, {
        role: index === 0 ? "user" : "assistant",
        content: `${id === "old" ? "quasar question" : id} ${"x".repeat(700)}`,
        timestamp: 1_700_000_000_000 + index,
      });
    }
    projection = await createSessionRowProjection({ cfg: config });
    unbindProjection = bindEmbeddedSessionRowProjection(Promise.resolve(projection));
  });

  afterEach(async () => {
    try {
      unbindProjection?.();
      projection?.dispose();
      await projection?.ensureMaterialized();
    } finally {
      try {
        await state?.cleanup();
      } finally {
        vi.restoreAllMocks();
      }
    }
  });

  it.each([false, true])(
    "recalls an old search hit outside the newest tail (physical selector: %s)",
    async (includeSessionId) => {
      const result = await toolsFor().search.execute("find", { query: "quasar" });
      const hits = (result.details as { results: (typeof selector)[] }).results;
      expect(hits).toHaveLength(1);
      const hit = expectDefined(hits[0], "search hit");
      expect(hit).toMatchObject(selector);
      const tail = await history({ sessionKey: hit.sessionKey, limit: 1 });
      expect(messageIds(tail)).toEqual(["newest"]);
      expect(tail).not.toHaveProperty("offset");
      const recalled = await history({
        sessionKey: hit.sessionKey,
        messageId: hit.messageId,
        ...(includeSessionId ? { sessionId: hit.sessionId } : {}),
        limit: 1,
      });
      expect(messageIds(recalled)).toEqual(["old"]);
      expect(recalled).not.toHaveProperty("nextOffset");
    },
  );

  it.each(["quasar", "会"])(
    "searches %s without inventory paging and excludes another agent's matches",
    async (query) => {
      const hidden = { agentId: "main", sessionKey: "agent:main:hidden", sessionId: "hidden" };
      replaceSessionEntrySync(hidden, { sessionId: hidden.sessionId, updatedAt: Date.now() });
      await append("hidden-message", { role: "user", content: "quasar 明天下午开会讨论" }, hidden);
      await append("visible", { role: "user", content: "quasar 明天下午开会讨论" });
      const methods: string[] = [];
      const search = createSessionsSearchTool({
        config,
        agentId: scope.agentId,
        agentSessionKey: "agent:work:main",
        callGateway: async (request) => {
          methods.push(request.method);
          expect(request.method).not.toBe("sessions.list");
          return callGateway(request);
        },
      });
      const result = await search.execute("bounded-search", { query, limit: 1 });
      expect(result.details).toMatchObject({
        results: [expect.objectContaining({ sessionKey: scope.sessionKey, messageId: "visible" })],
      });
      expect(methods).toEqual(["sessions.search"]);
    },
  );

  it("recalls a stored call without its result, with tools, or as conversation only", async () => {
    const call = { type: "toolCall", id: "lookup", name: "read", arguments: { path: "sample" } };
    const text = { type: "text", text: "I checked the sample." };
    await append("mixed", { role: "assistant", content: [call, text] });
    await append("result", {
      role: "toolResult",
      toolCallId: "lookup",
      content: "sample contents",
    });
    const query = { sessionKey: scope.sessionKey, messageId: "mixed", limit: 10 };
    const raw = await gatewayHistory(query);
    for (const params of [
      {},
      { includeTools: false },
      { includeTools: true },
      { conversationOnly: true },
      { conversationOnly: true, includeTools: true },
    ]) {
      const result = await history({ ...query, ...params });
      expect(
        result.messages.find((row) => readChatHistoryMessageId(row) === "mixed"),
      ).toMatchObject({
        content: params.conversationOnly ? [text] : [call, text],
      });
      expect(messageIds(result).includes("result")).toBe(
        params.includeTools === true && !params.conversationOnly,
      );
    }
    expect((await gatewayHistory(query)).messages).toEqual(raw.messages);
  });

  it("returns no history for a missing anchor", async () => {
    expect(await history({ ...selector, messageId: "missing", limit: 1 })).toMatchObject({
      messages: [],
    });
  });

  it.each([
    { name: "recovered tail", seq: 3, offset: 2, windowReset: true, messageSequences: undefined },
    {
      name: "merged native/local tail",
      seq: 1,
      offset: 0,
      windowReset: undefined,
      messageSequences: { "id:local": 3 },
    },
  ])(
    "preserves continuation facts for the $name through the embedded tool",
    async ({ seq, offset, windowReset, messageSequences }) => {
      const messages = [
        { role: "assistant", content: "current tail", __openclaw: { id: "local", seq } },
      ];
      vi.spyOn(historyPages, "readChatHistoryPage").mockResolvedValueOnce({
        messages,
        responseOffset: 0,
        ...(windowReset ? { windowReset } : {}),
        pagination: {
          offset: 0,
          totalMessages: 3,
          rawPageMessages: 1,
          ...(messageSequences ? { messageSequences } : {}),
        },
      });
      const tool = toolsFor().history;
      const result = await tool.execute("history-continuation", {
        sessionKey: scope.sessionKey,
        limit: 1,
        offset,
      });
      expect(result.details).toMatchObject({
        messages,
        offset: 0,
        nextOffset: 1,
        hasMore: true,
        totalMessages: 3,
        ...(windowReset ? { windowReset: true } : {}),
      });
      expect(Value.Check(tool.outputSchema!, result.details)).toBe(true);
    },
  );

  it("reopens a search hit after a reset of the same physical session", async () => {
    await append("old-tool", { role: "toolResult", content: "synthetic scan result" });
    await appendTranscriptEvent(scope, {
      type: "reset",
      id: "reset",
      parentId: "old-tool",
      timestamp: "2026-09-07T16:00:00.000Z",
      reason: "new",
    });
    await append("fresh", makeUserMessage("fresh after reset", 1_700_000_000_400));

    const current = await history({ sessionKey: scope.sessionKey, limit: 10 });
    expect(messageIds(current)).toEqual(["reset", "fresh"]);
    const search = await toolsFor().search.execute("find", { query: "quasar" });
    expect((search.details as { results: Array<{ messageId?: string }> }).results).toEqual([
      expect.objectContaining(selector),
    ]);
    const recalled = await history({ ...selector, includeTools: true, limit: 10 });
    expect(messageIds(recalled)).toEqual(["old", "middle", "newest", "old-tool", "reset"]);
  });

  it.each(["missing", "wrong-key", "wrong-agent"])(
    "rejects a %s physical session binding instead of returning the tail",
    async (binding) => {
      const readPage = vi.spyOn(historyPages, "readChatHistoryPage");
      if (binding !== "missing") {
        const other = {
          agentId: binding === "wrong-agent" ? "main" : "work",
          sessionKey: binding === "wrong-agent" ? "agent:main:recall" : "agent:work:other",
          sessionId: binding,
        };
        replaceSessionEntrySync(other, { sessionId: binding, updatedAt: Date.now() });
        await append("old", { role: "user", content: "other session" }, other);
      }
      await expect(history({ ...selector, sessionId: binding, limit: 1 })).rejects.toThrow(
        "sessionId does not belong to sessionKey",
      );
      expect(readPage).not.toHaveBeenCalled();
    },
  );

  it("reopens an archived physical session without the replacement's start boundary", async () => {
    const archived = { ...scope, sessionId: "archived-session" };
    await append(
      "announcement",
      {
        role: "user",
        provenance: { kind: "inter_session", sourceTool: "subagent_announce" },
        content: "archived announcement",
        timestamp: 1_600_000_000_000,
      },
      archived,
    );
    await append(
      "archived-answer",
      {
        role: "assistant",
        content: "archived answer",
        timestamp: 1_600_000_000_001,
      },
      archived,
    );
    replaceSessionEntrySync(scope, {
      sessionId: scope.sessionId,
      updatedAt: Date.now(),
      sessionStartedAt: 1_700_000_000_000,
    });
    const result = await history({
      ...selector,
      sessionId: archived.sessionId,
      messageId: "archived-answer",
      limit: 1,
    });
    expect(messageIds(result)).toEqual(["archived-answer"]);
  });

  it("preserves the anchor when the embedded transport byte cap drops neighbors", async () => {
    vi.spyOn(historyBudget, "getMaxChatHistoryMessagesBytes").mockReturnValue(1_200);
    const result = await gatewayHistory({ ...selector, limit: 3 });
    expect(messageIds(result)).toEqual(["old"]);
    expect(Buffer.byteLength(JSON.stringify(result.messages))).toBeLessThanOrEqual(1_200);
  });

  it.each(["self", "sandbox", "cross-agent"])(
    "keeps %s access restrictions intact",
    async (restriction) => {
      const cfg: OpenClawConfig = {
        ...config,
        tools: {
          sessions: {
            visibility:
              restriction === "self" ? "self" : restriction === "sandbox" ? "all" : "agent",
          },
        },
      };
      const tools = toolsFor(cfg, restriction === "sandbox");
      const target =
        restriction === "cross-agent" ? { ...selector, sessionKey: "agent:main:other" } : selector;
      expect((await tools.history.execute("denied", target)).details).toMatchObject({
        status: "forbidden",
      });
      expect(
        (await tools.search.execute("hidden", { query: "quasar", sessionKey: target.sessionKey }))
          .details,
      ).toMatchObject({ status: "forbidden" });
    },
  );

  it.each([
    { offset: 0, messageId: "old", error: "offset and messageId cannot be used together" },
    { sessionId: scope.sessionId, error: "sessionId requires messageId" },
  ])("rejects incompatible history selectors: $error", async ({ error, ...params }) => {
    await expect(gatewayHistory({ sessionKey: scope.sessionKey, ...params })).rejects.toThrow(
      error,
    );
  });
});
