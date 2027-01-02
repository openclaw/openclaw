// @vitest-environment node
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentActivityItem } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import { event, toolEvent } from "./chat-history.inflight.test-support.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { retireDeliveredQueuedUserTurn } from "./chat-send-support.ts";
import { buildChatItems } from "./chat-thread-build.ts";
import { admitStoredChatComposerQueueItemResult } from "./composer-queue-persistence.ts";
import {
  getChatSessionProjection,
  publishChatSessionProjection,
  reduceChatSessionProjection,
} from "./history-merge.ts";
import { applyHistoryDeltaMessages, applySessionMessagePayload } from "./session-message-apply.ts";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
  readChatSessionSnapshot,
  type ChatMessageCache,
} from "./session-message-cache.ts";
import { handleAgentEvent } from "./tool-stream.ts";

function createState(handler: (params?: unknown) => unknown) {
  return makeChatHost({
    requestHandlers: { "chat.history": handler },
    sessionKey: "main",
    connectionEpoch: 1,
  });
}

function message(
  role: "assistant" | "user",
  content: unknown,
  id: string,
  seq: number,
  metadata = {},
) {
  return { role, content, __openclaw: { id, seq, ...metadata } };
}
const sessionInfo = (overrides: Partial<GatewaySessionRow> = {}): GatewaySessionRow => ({
  key: "main",
  kind: "direct",
  sessionId: "session-cursor",
  updatedAt: 2,
  ...overrides,
});
const persisted = (row: ReturnType<typeof message>, extra = {}) => ({
  message: row,
  messageId: row["__openclaw"].id,
  messageSeq: row["__openclaw"].seq,
  ...extra,
});
function delta<T>(cursor: string, messages: T[], row: Partial<GatewaySessionRow> = {}) {
  return { kind: "delta", deltaCursor: cursor, messages, sessionInfo: sessionInfo(row) };
}
const fallback = (text: string, itemId: string) => ({
  itemId,
  replacementText: text,
  source: "segment",
});
const toolCall = (id: string, name: string) => ({ type: "toolCall", id, name, arguments: {} });
const preamble = (seq: number, itemId: string, progressText: string) =>
  event(seq, "item", { kind: "preamble", itemId, progressText });
const cachedSnapshot = (state: ReturnType<typeof createState>) =>
  readChatSessionSnapshot(state.chatMessagesBySession!, state, { sessionKey: state.sessionKey });

function seedCachedHistory(
  state: ReturnType<typeof createState>,
  messages: unknown[],
  deltaCursor?: string,
): ChatMessageCache {
  const cache: ChatMessageCache = new Map();
  state.chatMessagesBySession = cache;
  const snapshot = {
    ...(deltaCursor !== undefined ? { deltaCursor } : {}),
    displayedLeafEntryId: state.chatDisplayedLeafEntryId,
    messages,
    pagination: { hasMore: false, completeSnapshot: true } as const,
    sessionId: "session-cursor",
  };
  applyChatCacheSnapshot(state, snapshot);
  cacheChatSessionSnapshot(cache, state, { sessionKey: state.sessionKey }, snapshot);
  return cache;
}

async function loadHistoryWithBrowserTimers(state: ReturnType<typeof createState>): Promise<void> {
  vi.stubGlobal("window", globalThis);
  await loadChatHistory(state);
  await vi.waitFor(() => expect(state.chatToolMessages).toHaveLength(1));
}

describe("chat history cursor revalidation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { name: "empty", payloads: [] },
    {
      name: "turns, replay, corrected sequences and late insertion",
      payloads: [
        persisted(message("user", "prompt", "u", 2, { idempotencyKey: "send:user" })),
        persisted(message("assistant", "draft", "a", 3)),
        persisted(message("assistant", "revised", "a", 4)),
        persisted(message("assistant", "late", "late", 3)),
        persisted(message("assistant", "peer", "peer", 4)),
        persisted(message("assistant", "final", "a", 4)),
      ],
    },
    {
      name: "imported identities and incomplete imports",
      payloads: [
        persisted(message("user", "import", "cached", 2, { importedFrom: "cli" })),
        persisted(message("user", "updated", "different", 2, { importedFrom: "cli" })),
        { message: { role: "user", __openclaw: { importedFrom: "cli", seq: 2 } } },
        persisted(
          message("user", "external", "cached", 2, {
            importedFrom: "cli",
            cliSessionId: "session",
            externalId: "external",
          }),
        ),
        { message: { role: "user", __openclaw: { importedFrom: "cli" } }, messageSeq: 3 },
      ],
    },
    {
      name: "steer adoption and active assistant pruning",
      payloads: [
        persisted(
          message("user", "redirect", "steer", 2, {
            idempotencyKey: "steer:user",
            steerTargetRunId: "target",
          }),
        ),
        {
          message: {
            ...message("assistant", "progress", "progress", 3, { runId: "target" }),
            openclawStreamFallback: fallback("progress", "item"),
          },
        },
      ],
    },
  ])("matches ordered delivery for $name", ({ name, payloads }) => {
    const setup = () => {
      const state = createState(() => undefined);
      seedCachedHistory(state, [message("user", "cached", "cached", 1)], "cursor");
      state.chatStream = "working";
      state.chatStreamStartedAt = 10;
      state.chatStreamSegments = [
        { text: "progress", itemId: "item", runId: "target", ts: 11 },
        { text: "other", itemId: "item", runId: "other", ts: 12 },
      ];
      return state;
    };
    const expected = setup();
    const actual = setup();
    for (const payload of payloads) {
      applySessionMessagePayload(expected, payload, true, { kind: "history-delta" });
    }
    publishChatSessionProjection(actual, applyHistoryDeltaMessages(actual, payloads, true));
    expect(getChatSessionProjection(actual)).toEqual(getChatSessionProjection(expected));
    expect(actual.chatMessages).toEqual(expected.chatMessages);
    expect(actual.chatRunId).toBe(expected.chatRunId);
    expect(actual.chatStream).toBe(expected.chatStream);
    expect(actual.chatStreamStartedAt).toBe(expected.chatStreamStartedAt);
    expect(actual.chatStreamSegments).toEqual(expected.chatStreamSegments);
    expect(actual.toolStreamById).toEqual(expected.toolStreamById);
    if (name === "steer adoption and active assistant pruning") {
      expect(actual.chatRunId).toBe("target");
      expect(actual.chatStreamSegments.map((segment) => segment.runId)).toEqual(["other"]);
    }
  });

  it("publishes one cursor catch-up without revisiting the warm transcript per row", async () => {
    const row = (seq: number) =>
      message(seq % 2 ? "user" : "assistant", `turn ${seq}`, `id-${seq}`, seq, {
        runId: `run-${Math.ceil(seq / 2)}`,
      });
    const warm = Array.from({ length: 400 }, (_, index) => row(index + 1));
    const tail = Array.from({ length: 50 }, (_, index) => row(index + 401));
    const state = createState(() =>
      delta(
        "next",
        tail.map((item) => persisted(item)),
      ),
    );
    seedCachedHistory(state, warm, "previous");
    const before = getChatSessionProjection(state);
    let reads = 0;
    for (const entry of before.entries) {
      const { identity, message: entryMessage } = entry;
      Object.defineProperties(entry, {
        identity: {
          get: () => {
            reads++;
            return identity;
          },
        },
        message: {
          get: () => {
            reads++;
            return entryMessage;
          },
        },
      });
    }
    let displayed = state.chatMessages;
    let writes = 0;
    Object.defineProperty(state, "chatMessages", {
      get: () => displayed,
      set: (messages: unknown[]) => {
        writes++;
        displayed = messages;
      },
    });

    await loadChatHistory(state);

    expect(writes).toBe(1);
    expect(reads).toBeLessThan(12 * warm.length);
    expect(displayed).toEqual(warm.concat(tail));
    expect(before.messages).toEqual(warm);
    expect(getChatSessionProjection(state).messages).toEqual(displayed);
    expect(cachedSnapshot(state)?.deltaCursor).toBe("next");
  });

  it("catches up a lagging split after a sibling advances", async () => {
    const cached = message("user", "First turn", "user-1", 1);
    const reply = message("assistant", "New reply", "answer-2", 2);
    const handler = vi.fn(async (params?: unknown) =>
      delta("cursor-2", asOptionalRecord(params)?.cursor === "cursor-1" ? [persisted(reply)] : []),
    );
    const first = createState(handler);
    const second = createState(handler);
    second.client = first.client;
    second.sessions = first.sessions;
    const cache = seedCachedHistory(first, [cached], "cursor-1");
    seedCachedHistory(second, [cached], "cursor-1");
    second.chatMessagesBySession = cache;
    await loadChatHistory(first);
    expect(first.chatMessages).toEqual([cached, reply]);
    expect(second.chatMessages).toEqual([cached]);
    await loadChatHistory(second);
    expect(second.chatMessages).toEqual([cached, reply]);
    expect(handler).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: "cursor-1" }));
  });

  it("replaces a cached anonymous reply with its persisted history row", async () => {
    const user = message("user", "First turn", "user-1", 1);
    const reply = message("assistant", "Same reply", "answer-2", 2);
    const cached = [user, { role: "assistant", content: "Same reply" }];
    const handler = vi.fn(async (params?: unknown) =>
      asOptionalRecord(params)?.cursor
        ? delta("cursor-2", [persisted(reply)])
        : { messages: [user, reply], sessionId: "session-cursor", deltaCursor: "cursor-2" },
    );
    handler.mockResolvedValueOnce({
      messages: [user],
      sessionId: "session-cursor",
      deltaCursor: "cursor-1",
    });
    const state = createState(handler);
    seedCachedHistory(state, cached, "cursor-1");
    await loadChatHistory(state);
    expect(state.chatMessages).toEqual(cached);
    expect(cachedSnapshot(state)?.messages).toEqual(cached);
    await loadChatHistory(state);
    expect(state.chatMessages).toEqual([user, reply]);
    expect(handler.mock.calls.map(([params]) => asOptionalRecord(params)?.cursor)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it.each(["prompt", "session", "branch", "reset"])(
    "drops the cached anonymous reply on a %s change",
    async (change) => {
      const user = message("user", "First turn", "user-1", 1);
      const saved = change === "prompt" ? message("user", "First turn", "user-2", 1) : user;
      const state = createState(() => ({
        messages: [saved],
        windowReset: change === "reset",
        sessionInfo: sessionInfo({
          sessionId: change === "session" ? "other" : "session-cursor",
          activeLeafEntryId: change === "branch" ? "other" : "leaf",
        }),
      }));
      state.chatDisplayedLeafEntryId = "leaf";
      seedCachedHistory(state, [user, { role: "assistant", content: "Old reply" }], "cursor-1");
      await loadChatHistory(state);
      expect(state.chatMessages).toEqual([saved]);
    },
  );

  it.each(["session", "agent", "transcript", "reset"] as const)(
    "does not reuse a pane cursor after its %s changes",
    async (transition) => {
      const handler = vi.fn(async () => ({
        messages: [message("assistant", "Replacement history", "replacement", 1)],
        sessionId: "replacement-session",
      }));
      const state = createState(handler);
      state.sessionKey = "global";
      state.assistantAgentId = "main";
      seedCachedHistory(state, [message("user", "Previous history", "previous", 1)], "old-cursor");
      if (transition === "session") {
        state.sessionKey = "agent:main:other";
      } else if (transition === "agent") {
        state.assistantAgentId = "other";
      } else if (transition === "transcript") {
        state.currentSessionId = "replacement-session";
      } else {
        reduceChatSessionProjection(state, { type: "sessionReset" });
      }
      await loadChatHistory(state);
      expect(handler).toHaveBeenCalledExactlyOnceWith(
        expect.not.objectContaining({ cursor: expect.anything() }),
      );
      expect(state.chatMessages.map(extractText)).toEqual(["Replacement history"]);
    },
  );

  it("retains an attributed pending steer across a leaf advance before history-delta persistence", async () => {
    vi.stubGlobal("sessionStorage", createStorageMock());
    const sessionKey = "agent:main:participant-steer";
    const sendRunId = "bob-send";
    const aliceFinal = {
      ...message("assistant", "Alice finished the command.", "alice-final", 4),
      timestamp: 2000,
    };
    const handler = vi.fn(async (): Promise<unknown> =>
      delta("cursor-4", [persisted(aliceFinal, { sessionKey, runId: "alice-run" })], {
        key: sessionKey,
        activeLeafEntryId: "alice-final",
        updatedAt: 2000,
        hasActiveRun: false,
        status: "done",
        lastRunId: "alice-run",
      }),
    );
    const state = createState(handler);
    state.sessionKey = sessionKey;
    state.chatDisplayedLeafEntryId = "alice-tool-result";
    seedCachedHistory(
      state,
      [
        message("user", "Run the long command.", "alice-user", 1, {
          idempotencyKey: "alice-run:user",
          senderId: "alice-profile",
          senderName: "Alice Proof",
        }),
        message("assistant", [toolCall("exec-call", "exec")], "alice-tool-call", 2),
        {
          role: "toolResult",
          toolCallId: "exec-call",
          content: "Command finished.",
          __openclaw: { id: "alice-tool-result", seq: 3 },
        },
      ],
      "cursor-3",
    );
    const queued: ChatQueueItem = {
      id: "bob-queued-send",
      text: "Reply exactly: BOB_STEER_ACK",
      createdAt: 1500,
      sendRunId,
      sendState: "sending",
      sendAttempts: 1,
      queueMode: "steer",
      sessionKey,
      sender: { id: "bob-profile", name: "Bob Proof" },
    };
    expect(
      admitStoredChatComposerQueueItemResult(
        state,
        captureChatOutboxAdmission(state, sessionKey, queued.agentId),
        queued,
      ),
    ).toBe("admitted");
    state.chatQueue = [queued];
    const renderedBobMessages = () =>
      buildChatItems({
        paneId: "participant-steer-cursor",
        sessionKey,
        runId: state.chatRunId,
        messages: state.chatMessages,
        queue: state.chatQueue,
        toolMessages: state.chatToolMessages,
        streamSegments: state.chatStreamSegments,
        stream: state.chatStream,
        streamStartedAt: state.chatStreamStartedAt,
        showToolCalls: true,
      }).flatMap((item) =>
        item.kind === "group" && item.role === "user"
          ? item.messages.filter(({ message: candidate }) => extractText(candidate) === queued.text)
          : [],
      );
    expect(renderedBobMessages()).toHaveLength(1);

    expect(await retireDeliveredQueuedUserTurn(state, sendRunId, { sessionKey })).toBe("retired");
    expect(state.chatQueue).toEqual([]);
    expect(renderedBobMessages()).toHaveLength(1);
    await loadChatHistory(state);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ cursor: "cursor-3" }));
    expect(state.chatDisplayedLeafEntryId).toBe("alice-final");
    expect(renderedBobMessages()).toHaveLength(1);

    const persistedBob = {
      ...message("user", queued.text, "bob-user", 5, {
        idempotencyKey: `${sendRunId}:user`,
        senderId: "bob-profile",
        senderName: "Bob Proof",
        recordTimestampMs: 2500,
      }),
      timestamp: queued.createdAt,
      idempotencyKey: `${sendRunId}:user`,
    };
    handler.mockResolvedValueOnce(
      delta("cursor-5", [persisted(persistedBob, { sessionKey, clientRunId: sendRunId })], {
        key: sessionKey,
        activeLeafEntryId: "bob-user",
        updatedAt: 2500,
        hasActiveRun: true,
        status: "running",
        lastRunId: "alice-run",
      }),
    );
    await loadChatHistory(state);

    expect(renderedBobMessages()).toHaveLength(1);
    expect(
      state.chatMessages.filter((candidate) => extractText(candidate) === queued.text),
    ).toEqual([persistedBob]);
  });

  it("retains live and terminal run ownership across an accepted delta leaf advance", async () => {
    const state = createState(() =>
      delta("cursor-2", [], {
        activeLeafEntryId: "next-leaf",
        updatedAt: 2,
        hasActiveRun: true,
      }),
    );
    state.chatDisplayedLeafEntryId = "previous-leaf";
    seedCachedHistory(state, [], "cursor-1");
    reduceChatSessionProjection(state, {
      type: "runTerminal",
      runId: "completed-run",
      status: "completed",
    });
    const projection = reduceChatSessionProjection(state, {
      type: "runDelta",
      runId: "active-run",
      message: message("assistant", "Still working.", "live-message", 1),
    });

    await loadChatHistory(state);

    const current = getChatSessionProjection(state);
    expect(current.scope.activeLeafEntryId).toBe("next-leaf");
    expect(current.runs).toBe(projection.runs);
  });

  it("keeps cached paint while replay hydrates prepared completion in place", async () => {
    const items: AgentActivityItem[] = [
      {
        itemId: "call-1",
        toolCallId: "call-1",
        kind: "tool",
        phase: "end",
        title: "Read file",
        status: "completed",
      },
    ];
    const call = toolCall("call-1", "read");
    const cached = message("assistant", [call], "assistant-tool", 1);
    const replayed = {
      ...cached,
      content: [call, { type: "toolResult", toolCallId: "call-1", text: "file contents" }],
    };
    const response = createDeferred<Record<string, unknown>>();
    const handler = vi.fn(() => response.promise);
    const state = createState(handler);
    seedCachedHistory(state, [cached], "cursor-1");

    const load = loadChatHistory(state);

    expect(state.chatMessages).toEqual([cached]);
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: "cursor-1", sessionKey: "main" }),
    );
    response.resolve({
      ...delta("cursor-2", [persisted(replayed, { sessionKey: "main" })]),
      activity: [{ messageId: "assistant-tool", items }],
    });
    await load;

    const hydrated = { ...replayed, activity: items };
    expect(state.chatMessages).toEqual([hydrated]);
    expect(cachedSnapshot(state)).toMatchObject({
      deltaCursor: "cursor-2",
      messages: [hydrated],
    });
  });

  it.each(["delta", "full"] as const)(
    "retires a missed failure after successful %s history and rejects stale replay",
    async (kind) => {
      const cached = message("user", "cached", "cached-user", 1, {
        idempotencyKey: "run-first:user",
      });
      const history = (
        cursor: string,
        messages: ReturnType<typeof message>[],
        row: Partial<GatewaySessionRow>,
      ) =>
        kind === "delta"
          ? delta(
              cursor,
              messages.map((entry) => persisted(entry, { runId: "run-retry" })),
              row,
            )
          : { messages: [cached, ...messages], sessionInfo: sessionInfo(row) };
      const failed = history("cursor-2", [], {
        status: "failed",
        hasActiveRun: false,
        lastRunId: "run-first",
        lastRunError:
          "Git clone could not reach GitHub. Check the Gateway network connection and retry.",
      });
      const handler = vi.fn(async (_params?: unknown): Promise<unknown> => failed);
      const state = createState(handler);
      if (kind === "delta") {
        seedCachedHistory(state, [cached], "cursor-1");
      }

      await loadChatHistory(state);

      expect(state.chatMessages).toEqual([cached]);
      expect(state.chatRunError?.summary).toContain(
        "Check the Gateway network connection and retry.",
      );
      if (kind === "delta") {
        expect(cachedSnapshot(state)?.deltaCursor).toBe("cursor-2");
      }

      const reply = message("assistant", "Recovery completed.", "retry-answer", 3, {
        idempotencyKey: "run-retry",
        runId: "run-retry",
      });
      const recovered =
        kind === "delta"
          ? [reply]
          : [
              message("user", "Try again", "retry-user", 2, { idempotencyKey: "run-retry:user" }),
              reply,
            ];
      handler.mockResolvedValueOnce(
        history("cursor-3", recovered, {
          updatedAt: 3,
          status: "done",
          hasActiveRun: false,
          lastRunId: "run-retry",
        }),
      );
      await loadChatHistory(state);

      if (kind === "delta") {
        expect(handler).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: "cursor-2" }));
      }
      expect(state.chatMessages).toEqual([cached, ...recovered]);
      expect(state.currentSessionId).toBe("session-cursor");
      expect(state.chatRunId).toBeNull();
      expect(state.chatRunError).toBeNull();
      expect(getChatSessionProjection(state).runs["run-first"]).toMatchObject({
        status: "error",
        errorMessage: failed.sessionInfo?.lastRunError,
      });
      handler.mockResolvedValueOnce(failed);
      await loadChatHistory(state);
      expect(state.chatRunError).toBeNull();
    },
  );

  it.each([
    ["delta", "run-other"],
    ["full", "run-live"],
  ] as const)(
    "restores active commentary once from %s history with persisted owner %s",
    async (kind, persistedRunId) => {
      const cached = message("user", "cached", "cached-user", 1);
      const text = "Checking the workspace";
      const commentary = {
        ...message("assistant", text, "persisted-commentary", 2, { runId: persistedRunId }),
        openclawStreamFallback: fallback(text, "preamble-restored"),
      };
      const cachedMessages = [cached, commentary];
      const handler = vi.fn(async (_params?: unknown) => ({
        ...(kind === "delta"
          ? { kind: "delta", messages: [], deltaCursor: "cursor-2" }
          : { messages: cachedMessages }),
        sessionInfo: sessionInfo({
          hasActiveRun: true,
          activeRunIds: ["run-live"],
          status: "running",
        }),
        inFlightRun: {
          runId: "run-live",
          text: "",
          startedAt: 900,
          events: [
            preamble(1, "preamble-restored", text),
            toolEvent("call-restored"),
            {
              ...event(3, "usage", {
                outputTokens: 695,
                context: { totalTokens: 1500, contextWindow: 8000 },
              }),
              ts: 1100,
            },
          ],
        },
      }));
      const state = createState(handler);
      if (kind === "delta") {
        seedCachedHistory(state, cachedMessages, "cursor-1");
      }

      await loadHistoryWithBrowserTimers(state);

      expect(state.chatRunId).toBe("run-live");
      expect(state.chatRunUsageById?.get("run-live")?.outputTokens).toBe(695);
      if (persistedRunId === "run-live") {
        expect(state.chatStreamSegments).toEqual([]);
      } else {
        expect(state.chatStreamSegments).toContainEqual(
          expect.objectContaining({
            itemId: "preamble-restored",
            runId: "run-live",
            text: "Checking the workspace",
            ts: 900,
          }),
        );
      }
      expect(state.chatMessages).toEqual(cachedMessages);
      expect(state.chatToolMessages).toContainEqual(
        expect.objectContaining({
          runId: "run-live",
          toolCallId: "call-restored",
          content: [expect.objectContaining({ type: "toolcall", name: "read" })],
        }),
      );
    },
  );

  it.each([
    ["aborted", false],
    ["error", false],
    ["final", true],
  ] as const)(
    "adopts live commentary once across %s and cursor catch-up (history first: %s)",
    async (terminal, historyFirst) => {
      const runId = "commentary-run";
      const text = "Checking the workspace.";
      const prompt = {
        ...message("user", "Inspect the workspace", "user", 1, { idempotencyKey: `${runId}:user` }),
        timestamp: 1,
      };
      const commentary = {
        ...message("assistant", text, "commentary", 2, { runId, mirrorOrigin: "codex-app-server" }),
        timestamp: 2,
        openclawStreamFallback: fallback(text, "item-1"),
      };
      const payload = persisted(commentary, { sessionKey: "main" });
      const handler = vi.fn(async () =>
        delta("cursor-2", [payload], {
          updatedAt: 3,
          hasActiveRun: historyFirst,
          activeRunIds: historyFirst ? [runId] : [],
        }),
      );
      const state = createState(handler);
      seedCachedHistory(state, [prompt], "cursor-1");
      state.chatRunId = runId;
      const livePreamble = (seq: number) => ({
        ...preamble(seq, "item-1", text),
        runId,
        ts: 2,
      });
      handleAgentEvent(state, livePreamble(1));
      applySessionMessagePayload(state, payload, true, { kind: "live", activeRunId: runId });
      expect(state.chatMessages).toEqual([prompt, commentary]);
      expect(state.chatStreamSegments).toEqual([]);
      if (historyFirst) {
        await loadChatHistory(state);
      }
      handleChatGatewayEvent(state, {
        runId,
        sessionKey: "main",
        state: terminal,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Workspace inspected." }],
          timestamp: 3,
        },
      });
      if (!historyFirst) {
        await loadChatHistory(state);
      }
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ cursor: "cursor-1" }));
      expect(state.chatMessages.map(extractText)).toEqual([
        "Inspect the workspace",
        text,
        "Workspace inspected.",
      ]);
      expect(state.chatMessages[1]).toEqual(commentary);
      expect(state.chatStreamSegments).toEqual([]);
      await loadChatHistory(state);
      handleAgentEvent(state, livePreamble(2));
      expect(state.chatMessages.filter((candidate) => extractText(candidate) === text)).toEqual([
        commentary,
      ]);
      expect(state.chatStreamSegments).toEqual([]);
    },
  );

  it("replaces a rejected cursor after accepting the full tail fetch", async () => {
    const cached = message("user", "cached", "cached-user", 1);
    const fresh = message("assistant", "fresh", "fresh-assistant", 2);
    const handler = vi
      .fn()
      .mockImplementationOnce(async () => ({ kind: "reset" }))
      .mockImplementationOnce(async () => {
        expect(cachedSnapshot(state)?.deltaCursor).toBe("cursor-stale");
        return {
          messages: [cached, fresh],
          deltaCursor: "cursor-fresh",
          sessionId: "session-cursor",
        };
      });
    const state = createState(handler);
    seedCachedHistory(state, [cached], "cursor-stale");

    await loadChatHistory(state);

    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ cursor: "cursor-stale" }));
    expect(handler.mock.calls[1]?.[0]).not.toHaveProperty("cursor");
    expect(state.chatMessages).toEqual([cached, fresh]);
    expect(cachedSnapshot(state)?.deltaCursor).toBe("cursor-fresh");
  });
});
