import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BOUNDED_CONTEXT_NOTICE } from "../../../../src/context-engine/transcript-byte-limit.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError, type GatewayBrowserClient } from "../../api/gateway.ts";
import {
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import { gatewayEventFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { historyBudget } from "./chat-host.test-support.ts";
import { handlePageGatewayEvent } from "./chat-state-events.test-support.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import {
  createSessionEventState,
  emitGatewayEvent,
  renderedTranscript,
} from "./chat-state.test-support.ts";
import { getChatSessionProjection, reduceChatSessionProjection } from "./history-merge.ts";
import {
  cacheChatSessionSnapshot,
  readChatMessagesFromCache,
  setChatHistoryCursor,
} from "./session-message-cache.ts";

function withAuthStatus(request: GatewayRequestHandler): GatewayRequestHandler {
  return (method, ...args) =>
    method === "models.authStatus"
      ? Promise.resolve({ ts: 0, providers: [] })
      : request(method, ...args);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("terminal reply recovery", () => {
  function createRecoveryPrompt(runId: string, text: string, seq = 1) {
    return {
      role: "user",
      content: [{ type: "text", text }],
      __openclaw: { id: "prompt-1", idempotencyKey: `${runId}:user`, seq },
    };
  }

  function createTerminalHistory(messages: unknown[], sessionKey = "agent:main:main") {
    return {
      messages,
      sessionId: "selected-session",
      sessionInfo: {
        key: sessionKey,
        kind: sessionKey === "global" ? ("global" as const) : ("direct" as const),
        updatedAt: 2,
        hasActiveRun: false,
        activeRunIds: [],
        status: "done" as const,
      },
    };
  }

  const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
  const retired = (text: string) => ({ ...assistant(text), openclawDisplayContent: [] });
  const reply = (runId: string, content: unknown) => ({
    role: "assistant",
    content,
    stopReason: "stop",
    __openclaw: { id: "reply-1", runId, seq: 2 },
  });
  const transcript = (...turns: [role: string, text: string][]) =>
    turns.map(([role, text]) => ({ role, text }));
  function event(state: ChatPageHost, payload: object, presented = true) {
    return () =>
      handlePageGatewayEvent(
        state,
        gatewayEventFrame("chat", { sessionKey: state.sessionKey, ...payload }),
        () => presented,
      );
  }
  function fixture(
    runId: string,
    promptText: string,
    replyContent: unknown,
    overrides: Partial<ChatPageHost> = {},
    authenticated = false,
  ) {
    const prompt = createRecoveryPrompt(runId, promptText);
    const persistedReply = reply(runId, replyContent);
    const request = vi.fn().mockResolvedValue(createTerminalHistory([prompt, persistedReply]));
    const { state } = createSessionEventState({
      chatMessages: [prompt],
      chatHistoryPagination: { hasMore: false },
      chatRunId: runId,
      pendingSessionMessageReloadSessionKey: null,
      client: authenticated
        ? createTestGatewayClient(withAuthStatus(request))
        : ({ request: withAuthStatus(request) } as unknown as GatewayBrowserClient),
      ...overrides,
    });
    return { prompt, persistedReply, request, state };
  }

  it.each([
    "final",
    "thinking final",
    "thinking denied",
    "thinking reset",
    "reset manual",
    "reset saved",
    "reset replacement",
    "window omission",
    "queued",
    "ordinary",
    "denied",
    "reset",
    "new turn",
    "aborted",
    "empty",
  ] as const)(
    "limits Retry suppression to a delivered final during a deferred session reload (%s)",
    async (kind) => {
      vi.useFakeTimers();
      try {
        const runId = "deferred-run";
        const { state, request, prompt } = fixture(runId, "Finish", []);
        const held = createDeferred<unknown>();
        const prior = createDeferred<unknown>();
        if (kind === "queued") {
          request.mockReturnValueOnce(prior.promise);
          void loadChatHistory(state, { deferBranches: true });
        }
        const reset = kind.startsWith("reset") || kind === "thinking reset";
        const windowReset = kind === "window omission";
        const denied = kind === "denied" || kind === "thinking denied";
        const thinking = kind.startsWith("thinking");
        if (reset) {
          setChatHistoryCursor(state, "prior");
          request.mockResolvedValueOnce({ kind: "reset" });
        }
        request
          .mockRejectedValueOnce(
            new GatewayProtocolRequestTimeoutError({
              method: "chat.history",
              timeoutMs: 30_000,
              requestSent: true,
            }),
          )
          .mockReturnValue(held.promise);
        if (kind !== "ordinary") {
          emitGatewayEvent(state, "session.message", {
            sessionKey: state.sessionKey,
            sessionId: state.currentSessionId,
            runId,
            hasActiveRun: true,
            messageId: "running-2",
            messageSeq: 2,
            message: { role: "assistant", content: [], stopReason: "toolUse" },
          });
          expect(state.pendingSessionMessageReloadSessionKey).toBe(state.sessionKey);
        }
        expect(request).toHaveBeenCalledTimes(kind === "queued" ? 1 : 0);
        if (thinking) {
          emitGatewayEvent(state, "agent", {
            sessionKey: state.sessionKey,
            runId,
            seq: 1,
            ts: 1,
            stream: "thinking",
            data: { itemId: "thinking-1", text: "Checking" },
          });
          expect(state.chatReasoning?.runId).toBe(runId);
        }
        event(
          state,
          {
            runId,
            state: kind === "aborted" ? "aborted" : "final",
            message: kind === "empty" || kind === "aborted" ? undefined : assistant("Done"),
          },
          false,
        )();
        if (kind === "ordinary") {
          void loadChatHistory(state, { deferBranches: true });
        }
        if (kind === "queued") {
          prior.resolve(createTerminalHistory([prompt]));
        }
        expect(state.chatRunId).toBeNull();
        expect(state.pendingSessionMessageReloadSessionKey).toBeNull();
        if (thinking) {
          const run = getChatSessionProjection(state).runs[runId];
          expect(run?.status).toBe("completed");
          expect(run?.acceptedFinalMessageIdentities).toHaveLength(1);
          expect(run?.message).toMatchObject({
            content: [
              { type: "thinking", thinking: "Checking" },
              { type: "text", text: "Done" },
            ],
          });
        }
        await vi.advanceTimersByTimeAsync(59_999);
        expect(getChatHistoryLoadState(state).phase).toBe("in-flight");
        if (kind === "new turn") {
          event(state, { runId: "next", state: "delta", deltaText: "Starting" }, false)();
          expect(state.chatRunId).toBe("next");
        }
        await vi.advanceTimersByTimeAsync(1);
        expect(request.mock.calls.map(([method]) => method)).toEqual(
          Array(kind === "queued" || reset ? 3 : 2).fill("chat.history"),
        );
        if (kind !== "aborted" && kind !== "empty") {
          expect(renderedTranscript(state)).toContainEqual({ role: "assistant", text: "Done" });
        }
        const suppressed =
          kind === "final" ||
          kind === "thinking final" ||
          denied ||
          kind === "queued" ||
          windowReset;
        expect(getChatHistoryLoadState(state).phase).toBe(suppressed ? "idle" : "failed");
        if (denied) {
          held.reject(new GatewayRequestError({ code: "FORBIDDEN", message: "History denied" }));
          await vi.advanceTimersByTimeAsync(0);
          expect(getChatHistoryLoadState(state)).toMatchObject({
            phase: "failed",
            message: "History denied",
          });
        } else if (reset || windowReset) {
          const replaced = kind === "reset replacement";
          const saved = kind === "reset saved";
          const nextRun = replaced ? "correction" : runId;
          const question = replaced ? createRecoveryPrompt(nextRun, "Revised") : prompt;
          const answer = replaced ? "Updated" : "Done";
          const page = createTerminalHistory(
            replaced || saved ? [question, reply(nextRun, assistant(answer).content)] : [question],
          );
          const manual =
            kind === "reset manual" ? loadChatHistory(state, { deferBranches: true }) : undefined;
          held.resolve({
            ...page,
            sessionInfo: {
              ...page.sessionInfo,
              sessionId: state.currentSessionId,
              lastRunId: nextRun,
            },
            hasMore: false,
            completeSnapshot: true,
            windowReset,
            deltaCursor: "after",
          });
          await manual;
          await vi.advanceTimersByTimeAsync(0);
          await vi.dynamicImportSettled();
          expect(getChatHistoryLoadState(state).phase).toBe("committed");
          expect(state.chatHistoryCursor?.cursor).toBe("after");
          expect(renderedTranscript(state)).toEqual(
            transcript(["user", replaced ? "Revised" : "Finish"], ["assistant", answer]),
          );
          expect(request.mock.calls.map(([method]) => method)).toEqual(
            Array(2 + Number(reset) + Number(Boolean(manual))).fill("chat.history"),
          );
        } else {
          held.resolve(createTerminalHistory([]));
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    "late",
    "manual",
    "saved",
    "other input",
    "other run",
    "other session",
    "other leaf",
    "rewind",
    "gap",
    "root",
  ] as const)("keeps a deferred final only on its own prompt leaf (%s)", async (kind) => {
    vi.useFakeTimers();
    try {
      const runId = "bicycle";
      const first = { role: "user", content: "Which pier?", __openclaw: { id: "pier", seq: 1 } };
      const directions = {
        ...assistant("North"),
        __openclaw: { id: "north", seq: 2, runId: "directions" },
      };
      const prefix = kind === "root" ? [] : [first, directions];
      const prompt = createRecoveryPrompt(runId, "Bike?", kind === "gap" ? 5 : prefix.length + 1);
      const later = {
        role: "assistant",
        content: [],
        stopReason: "toolUse",
        __openclaw: { id: "descendant", seq: 4, runId },
      };
      const priorLeaf = kind === "root" ? null : kind === "rewind" ? "descendant" : "north";
      const { state, request } = fixture(runId, "Bike?", [], {
        chatMessages: [...prefix, prompt, ...(kind === "rewind" ? [later] : [])],
        chatDisplayedLeafEntryId: priorLeaf,
        pendingSessionMessageReloadSessionKey: "agent:main:main",
      });
      setChatHistoryCursor(state, "prior");
      const tail = createDeferred<unknown>();
      request
        .mockResolvedValueOnce({ kind: "reset" })
        .mockRejectedValueOnce(
          new GatewayProtocolRequestTimeoutError({
            method: "chat.history",
            timeoutMs: 30_000,
            requestSent: true,
          }),
        )
        .mockReturnValue(tail.promise);
      event(state, { runId, state: "final", message: assistant("Lower deck") }, false)();
      await vi.advanceTimersByTimeAsync(60_050);
      expect(state.chatRunId).toBeNull();
      expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: true });
      expect(renderedTranscript(state).at(-1)).toEqual({ role: "assistant", text: "Lower deck" });
      expect(state.chatDisplayedLeafEntryId).toBe(priorLeaf);
      const manual =
        kind === "manual" || kind === "other run" || kind === "other session"
          ? loadChatHistory(state, { deferBranches: true })
          : undefined;
      const changed = kind === "other input" || kind === "other run";
      const saved = changed
        ? {
            role: "user",
            content: "Bike?",
            __openclaw: {
              id: kind === "other input" ? "other" : "prompt-1",
              idempotencyKey: kind === "other run" ? "other:user" : runId + ":user",
              seq: 3,
            },
          }
        : prompt;
      const leaf =
        kind === "other leaf"
          ? "sibling"
          : kind === "saved"
            ? "answer"
            : kind === "other input"
              ? "other"
              : "prompt-1";
      const rows: unknown[] = [...prefix, saved];
      if (kind === "saved") {
        rows.push({
          ...assistant("Upper deck"),
          stopReason: "stop",
          __openclaw: { id: "answer", seq: 4, runId },
        });
      }
      const page = createTerminalHistory(rows);
      const sessionId = kind === "other session" ? "new-session" : state.currentSessionId;
      tail.resolve({
        ...page,
        sessionId,
        sessionInfo: {
          ...page.sessionInfo,
          sessionId,
          lastRunId: kind === "other run" ? "other" : runId,
          activeLeafEntryId: leaf,
        },
        hasMore: false,
        completeSnapshot: true,
        deltaCursor: "after",
      });
      await manual;
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      expect(getChatHistoryLoadState(state).phase).toBe("committed");
      expect(state.chatDisplayedLeafEntryId).toBe(leaf);
      expect(getChatSessionProjection(state).scope.activeLeafEntryId).toBe(leaf);
      expect(state.chatHistoryCursor?.cursor).toBe("after");
      const expected =
        kind === "saved"
          ? "Upper deck"
          : kind === "manual" || kind === "late" || kind === "root"
            ? "Lower deck"
            : undefined;
      expect(renderedTranscript(state)).toEqual([
        ...(prefix.length ? transcript(["user", "Which pier?"], ["assistant", "North"]) : []),
        ...transcript(["user", "Bike?"]),
        ...(expected ? transcript(["assistant", expected]) : []),
      ]);
      expect(request.mock.calls.map(([method]) => method)).toEqual(
        Array(manual ? 4 : 3).fill("chat.history"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("hashes a delivered reply once without requesting recovery", () => {
    const runId = "delivered-final";
    const { state, request } = fixture(runId, "Finish", []);
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    event(state, { runId, state: "final", message: assistant("Done") })();
    expect(encode.mock.calls.filter(([text]) => text === JSON.stringify("Done"))).toHaveLength(1);
    expect(request).not.toHaveBeenCalled();
    expect(renderedTranscript(state)).toEqual(
      transcript(["user", "Finish"], ["assistant", "Done"]),
    );
  });

  it.each([
    [
      "media",
      { role: "assistant", content: [{ type: "image", url: "data:image/png;base64,aW1hZ2U=" }] },
    ],
    ["silent text", assistant("NO_REPLY")],
  ] as const)("does not recover a replayed %s final", (_kind, message) => {
    const runId = "replayed-final";
    const { state, request } = fixture(runId, "Finish", []);
    const finish = event(state, { runId, state: "final", message });
    finish();
    finish();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "checks notice-only reply recovery with persisted ID: %s",
    async (persisted) => {
      const runId = "notice-final";
      const { request, state, persistedReply } = fixture(
        runId,
        "Finish",
        assistant("Done").content,
      );
      const content = [
        { type: "text", text: "Status", openclawStatusNotice: true },
        { type: "thinking", thinking: "Pending" },
      ];
      const message = persisted ? reply(runId, content) : { role: "assistant", content };
      event(state, { runId, state: "final", message })();
      if (persisted) {
        expect(request).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(state.chatMessages).toContainEqual(persistedReply));
        expect(request).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each([
    ["whitespace", assistant("   "), true],
    ["omitted", undefined, true],
    ["null", null, true],
    ["retired while idle", retired("Saved reply"), false],
    ["retired while active", retired("The durable reply must appear below Done."), true],
    ["omitted while idle", undefined, false],
  ] as const)(
    "recovers the durable reply when the terminal message is %s",
    async (_name, terminalMessage, startsActive) => {
      const runId = "run-with-message-less-terminal";
      const replyText = "The durable reply must appear below Done.";
      const { request, state } = fixture(
        runId,
        "Finish the dashboard task",
        assistant(replyText).content,
        { chatRunId: startsActive ? runId : null },
      );
      const terminal = {
        sessionKey: state.sessionKey,
        runId,
        state: "final",
        message: terminalMessage,
      };
      emitGatewayEvent(state, "chat", terminal);

      expect(state.chatRunId).toBeNull();
      expect(renderedTranscript(state)).toEqual(transcript(["user", "Finish the dashboard task"]));
      await vi.waitFor(() =>
        expect(request).toHaveBeenCalledWith(
          "chat.history",
          {
            sessionKey: state.sessionKey,
            knownState: {},
            ...historyBudget(80),
          },
          { signal: expect.any(AbortSignal), timeoutMs: 30_000, defaultTimeout: true },
        ),
      );
      await vi.waitFor(() => expect(state.chatLoading).toBe(false));
      expect(request).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(renderedTranscript(state)).toEqual(
          transcript(["user", "Finish the dashboard task"], ["assistant", replyText]),
        ),
      );

      request.mockClear();
      emitGatewayEvent(state, "chat", terminal);
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("keeps a late bounded notice separate without reloading an already delivered answer", () => {
    const runId = "streamed-turn";
    const { state, request } = fixture(runId, "Finish", []);
    event(state, { runId, state: "final", message: assistant("Done") })();
    const notice = { type: "text", text: BOUNDED_CONTEXT_NOTICE, openclawStatusNotice: true };
    event(state, { runId, state: "final", message: { role: "assistant", content: [notice] } })();
    emitGatewayEvent(state, "agent", {
      sessionKey: state.sessionKey,
      runId,
      seq: 2,
      ts: Date.now(),
      stream: "compaction",
      data: { phase: "context_bounded", message: notice.text },
    });
    expect(state.guardianNotices).toMatchObject([
      { runId, source: "webchat", message: notice.text },
    ]);
    expect(renderedTranscript(state)).toEqual(
      transcript(["user", "Finish"], ["assistant", "Done"]),
    );
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { presented: true, terminal: "error" },
    { presented: false, terminal: "error" },
    { presented: true, terminal: "aborted" },
    { presented: false, terminal: "aborted" },
  ])("keeps delivered notices through terminal replay: %o", ({ presented, terminal }) => {
    const runId = "replayed-notice";
    const { state } = fixture(runId, "Finish", []);
    event(state, { runId, state: "final", message: assistant("Done") }, presented)();
    const notice = { type: "text", text: BOUNDED_CONTEXT_NOTICE, openclawStatusNotice: true };
    const finish = (timestamp: number) =>
      event(
        state,
        { runId, state: "final", message: { role: "assistant", content: [notice], timestamp } },
        presented,
      )();
    finish(1);
    const delivered = state.guardianNotices?.[0];
    expect(delivered).toMatchObject({ runId, source: "webchat", timestamp: 1 });
    finish(2);
    for (const webchatNotice of [false, true]) {
      handlePageGatewayEvent(
        state,
        gatewayEventFrame("agent", {
          sessionKey: state.sessionKey,
          runId,
          seq: webchatNotice ? 3 : 2,
          ts: 3,
          stream: "compaction",
          data: { phase: "context_bounded", message: notice.text, webchatNotice },
        }),
        () => presented,
      );
    }
    event(state, { runId, state: terminal, errorMessage: "Late terminal replay" }, presented)();
    expect(state.guardianNotices).toHaveLength(1);
    expect(state.guardianNotices?.[0]).toBe(delivered);
    expect(state.pendingHistoryNotice ?? null).toBeNull();
    expect(renderedTranscript(state)).toEqual(
      transcript(["user", "Finish"], ["assistant", "Done"]),
    );
  });

  it.each([false, true])(
    "retains a background warning in its own cache (combined=%s)",
    (combined) => {
      const runId = "background-notice";
      const cache = new Map();
      const { state } = fixture("foreground-run", "Stay here", [], {
        chatMessagesBySession: cache,
      });
      const target = { sessionKey: "agent:main:background" };
      cacheChatSessionSnapshot(cache, state, target, {
        messages: [],
        pagination: { hasMore: false, completeSnapshot: true },
        sessionId: "background-session",
      });
      const notice = { type: "text", text: BOUNDED_CONTEXT_NOTICE, openclawStatusNotice: true };
      const frame = gatewayEventFrame("chat", {
        ...target,
        runId,
        state: "final",
        message: {
          role: "assistant",
          content: combined ? [...assistant("Background answer").content, notice] : [notice],
        },
      });
      const finish = () => handlePageGatewayEvent(state, frame);
      finish();
      finish();
      const cached = readChatMessagesFromCache(cache, state, target);
      expect(cached).toHaveLength(1);
      expect(JSON.stringify(cached)).toContain(BOUNDED_CONTEXT_NOTICE);
      if (combined) {
        expect(JSON.stringify(cached)).toContain("Background answer");
      }
      expect(state.guardianNotices ?? []).toHaveLength(0);
      expect(renderedTranscript(state)).toEqual(transcript(["user", "Stay here"]));
    },
  );

  it("leaves quoted notice text alone and ignores another session's warning", () => {
    const runId = "quote-turn";
    const { state } = fixture(runId, "Quote", []);
    const message = assistant(BOUNDED_CONTEXT_NOTICE);
    event(state, {
      sessionKey: "agent:main:other",
      runId: "other",
      state: "final",
      message: {
        role: "assistant",
        content: [{ ...message.content[0], openclawStatusNotice: true }],
      },
    })();
    event(state, { runId, state: "final", message })();
    expect(state.guardianNotices ?? []).toHaveLength(0);
    expect(renderedTranscript(state)).toEqual(
      transcript(["user", "Quote"], ["assistant", BOUNDED_CONTEXT_NOTICE]),
    );
  });

  it.each(["late", "combined", "queued"])(
    "keeps the answer and one bounded notice (%s)",
    async (order) => {
      const runId = "bounded-turn";
      const answer = assistant("Done");
      const { state, persistedReply } = fixture(runId, "Finish", answer.content);
      const notice = { type: "text", text: BOUNDED_CONTEXT_NOTICE, openclawStatusNotice: true };
      if (order === "late") {
        event(state, { runId, state: "final" })();
        await vi.waitFor(() => expect(state.chatMessages).toContainEqual(persistedReply));
      }
      if (order === "queued") {
        event(state, { runId, state: "delta", replace: true, message: assistant(notice.text) })();
      }
      const finish = event(state, {
        runId,
        state: "final",
        message: {
          role: "assistant",
          content: order === "combined" ? [notice, ...answer.content] : [notice],
          text: order === "combined" ? notice.text + "\nDone" : notice.text,
        },
      });
      finish();
      if (order === "queued") {
        await vi.waitFor(() => expect(state.chatMessages).toContainEqual(persistedReply));
      }
      finish();
      expect(state.guardianNotices).toMatchObject([{ runId, message: notice.text }]);
      expect(renderedTranscript(state)).toEqual(
        transcript(["user", "Finish"], ["assistant", "Done"]),
      );
      expect(state.chatRunId).toBeNull();
    },
  );

  it("recovers a terminal failure once without retrying a missing receipt", async () => {
    vi.useFakeTimers();
    try {
      const runId = "failed-run";
      const request = vi.fn().mockResolvedValue({
        ...createTerminalHistory([]),
        sessionInfo: {
          ...createTerminalHistory([]).sessionInfo,
          status: "failed",
          lastRunId: runId,
          lastRunError: "Storage is unavailable",
        },
      });
      const { state } = createSessionEventState({
        chatRunId: runId,
        pendingSessionMessageReloadSessionKey: null,
        client: createTestGatewayClient(withAuthStatus(request)),
      });
      const fail = event(
        state,
        { runId, state: "error", errorMessage: "Storage is unavailable" },
        false,
      );
      fail();
      await vi.advanceTimersByTimeAsync(0);
      expect(request.mock.calls.filter(([method]) => method === "chat.history")).toHaveLength(1);
      expect(state.chatRunError).toMatchObject({ runId, summary: "Storage is unavailable" });
      fail();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(request.mock.calls.filter(([method]) => method === "chat.history")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["other session", "background run"])(
    "does not recover failure history for %s",
    (kind) => {
      const request = vi.fn();
      const { state } = createSessionEventState({
        chatRunId: "foreground-run",
        client: createTestGatewayClient(withAuthStatus(request)),
      });
      event(
        state,
        {
          sessionKey: kind === "other session" ? "agent:main:other" : state.sessionKey,
          runId: kind === "background run" ? "background-run" : "foreground-run",
          state: "error",
          errorMessage: "Another request failed",
        },
        false,
      )();
      expect(request).not.toHaveBeenCalled();
      expect(state.chatRunId).toBe("foreground-run");
    },
  );

  it("recovers once when history completed the run before its message-less terminal arrives", async () => {
    const runId = "run-completed-by-history-before-terminal";
    const { persistedReply, request, state } = fixture(
      runId,
      "Finish after the tool call",
      assistant("The durable final arrived after the snapshot.").content,
    );
    reduceChatSessionProjection(state, { type: "runTerminal", runId, status: "completed" });

    const finish = event(state, { runId, state: "final" });
    finish();

    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(state.chatMessages).toContainEqual(persistedReply));

    request.mockClear();
    finish();
    expect(request).not.toHaveBeenCalled();
  });

  it("recovers durable media from a message-less terminal", async () => {
    vi.useFakeTimers();
    try {
      const runId = "run-with-message-less-terminal";
      const { persistedReply, request, state } = fixture(
        runId,
        "Show the generated image",
        [{ type: "image", url: "data:image/png;base64,aW1hZ2U=" }],
        {},
        true,
      );
      const terminal = { sessionKey: state.sessionKey, runId, state: "final" };
      emitGatewayEvent(state, "chat", terminal);
      await vi.advanceTimersByTimeAsync(0);
      expect(request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(request).toHaveBeenCalledTimes(1);
      expect(state.chatMessages).toContainEqual(persistedReply);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([
    { name: "without a pending session-message reload", pendingReload: false },
    { name: "after a pending session-message reload", pendingReload: true },
  ])("waits for the old read before fresh terminal history $name", async ({ pendingReload }) => {
    const runId = "run-with-pre-final-history";
    const staleHistory = createDeferred<ChatHistoryResult>();
    const freshHistory = createDeferred<ChatHistoryResult>();
    const freshHistoryStarted = createDeferred();
    const request = vi
      .fn()
      .mockReturnValueOnce(staleHistory.promise)
      .mockImplementationOnce(() => {
        freshHistoryStarted.resolve();
        return freshHistory.promise;
      });
    const { prompt, persistedReply, state } = fixture(
      runId,
      "Finish after the stale snapshot",
      assistant("The post-final snapshot contains this reply.").content,
      {
        pendingSessionMessageReloadSessionKey: pendingReload ? "agent:main:main" : null,
        client: { request: withAuthStatus(request) } as unknown as GatewayBrowserClient,
      },
    );

    const preFinalLoad = loadChatHistory(state);
    expect(request).toHaveBeenCalledTimes(1);

    emitGatewayEvent(state, "chat", {
      sessionKey: state.sessionKey,
      runId,
      state: "final",
    });

    expect(request).toHaveBeenCalledTimes(1);
    staleHistory.resolve(createTerminalHistory([prompt]));
    await freshHistoryStarted.promise;
    expect(request).toHaveBeenCalledTimes(2);
    expect(renderedTranscript(state)).toEqual(
      transcript(["user", "Finish after the stale snapshot"]),
    );

    freshHistory.resolve(createTerminalHistory([prompt, persistedReply]));
    await preFinalLoad;
    expect(state.chatLoading).toBe(false);
    expect(renderedTranscript(state)).toEqual(
      transcript(
        ["user", "Finish after the stale snapshot"],
        ["assistant", "The post-final snapshot contains this reply."],
      ),
    );
  });

  it.each([
    "background",
    "yielded",
    "live reply",
    "retired background",
    "retired yielded",
    "retired other session",
    "aborted",
  ])("does not recover history for a %s terminal", (kind) => {
    const runId = "foreground-run";
    const prompt = createRecoveryPrompt(runId, "Finish the dashboard task");
    const request = vi.fn();
    const { state } = createSessionEventState({
      chatRunId: runId,
      ...(kind === "background"
        ? {
            chatStream: "The foreground reply is still streaming.",
            chatStreamStartedAt: 123,
          }
        : kind === "live reply"
          ? { chatMessages: [prompt] }
          : {}),
      client: createTestGatewayClient(withAuthStatus(request)),
    });
    emitGatewayEvent(state, "chat", {
      sessionKey: state.sessionKey,
      runId: kind.endsWith("background") ? "background-run" : runId,
      state: kind === "aborted" ? "aborted" : "final",
      ...(kind.endsWith("yielded") ? { yielded: true, stopReason: "end_turn" } : {}),
      ...(kind === "retired other session" ? { sessionKey: "agent:main:other" } : {}),
      ...(kind.startsWith("retired") || kind === "aborted"
        ? {
            message: retired("Already retired"),
          }
        : {}),
      ...(kind === "live reply"
        ? {
            message: assistant("The live reply is already projected."),
          }
        : {}),
    });
    expect(request).not.toHaveBeenCalled();
    if (kind === "background") {
      expect(state.chatRunId).toBe(runId);
      expect(state.chatStream).toBe("The foreground reply is still streaming.");
      expect(state.chatStreamStartedAt).toBe(123);
    } else if (kind === "live reply") {
      expect(state.chatRunId).toBeNull();
      expect(renderedTranscript(state)).toEqual(
        transcript(
          ["user", "Finish the dashboard task"],
          ["assistant", "The live reply is already projected."],
        ),
      );
    }
  });
});
