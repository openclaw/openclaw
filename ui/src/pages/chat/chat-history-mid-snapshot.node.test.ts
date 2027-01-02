// @vitest-environment node
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { createState, emit, message, renderedText } from "./chat-history.inflight.test-support.ts";
import { loadChatHistory } from "./chat-history.ts";
import { getChatSessionProjection } from "./history-merge.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";
import { readChatHistoryCursor } from "./session-message-cache.ts";

it.each([
  ["before cursor", false, false, true],
  ["before cursor", false, false, false],
  ["during fresh read", false, false, false],
  ["before cursor", true, false, false],
  ["during fresh read", true, false, false],
  ["before cursor", true, true, false],
] as const)(
  "keeps the completed reply until history adopts it (persisted %s; keyed final: %s; already finished: %s; superseded: %s)",
  async (persistAt, keyed, alreadyFinished, superseded) => {
    const runId = "run-1";
    const sessionInfo = {
      key: "main",
      sessionId: "session-1",
      kind: "direct" as const,
      updatedAt: 1,
    };
    const prompt = message("user", "What is two plus two?", { id: "question", seq: 1 });
    const answer = "Two plus two is four.";
    const reply = {
      ...message("assistant", answer, { id: "reply", seq: 3, runId }),
      stopReason: "stop",
    };
    const obsolete = {
      ...message("assistant", "Let me check.", { id: "obsolete", seq: 2, runId }),
      stopReason: "toolUse",
    };
    const state = createState({ messages: [prompt], sessionInfo, deltaCursor: "cursor-1" });
    await loadChatHistory(state);
    const persist = (row: typeof reply) =>
      applySessionMessagePayload(state, { message: row, runId }, true, {
        kind: "live",
        activeRunId: state.chatRunId,
      });
    emit(state, runId, { state: "delta", seq: 1, deltaText: "Two plus two" });
    persist(obsolete);
    if (persistAt === "before cursor") {
      persist(reply);
    }
    const started = createDeferred();
    const fresh = createDeferred<ChatHistoryResult>();
    const settled = {
      ...sessionInfo,
      hasActiveRun: false,
      status: "done" as const,
      lastRunId: runId,
    };
    const request = vi
      .spyOn(state.client!, "request")
      .mockResolvedValueOnce({ kind: "reset" })
      .mockImplementationOnce(() => {
        started.resolve();
        return fresh.promise;
      });
    const omitted = { messages: [prompt], sessionInfo: settled, deltaCursor: "cursor-2" };
    if (superseded) {
      request.mockResolvedValueOnce({ kind: "reset" }).mockResolvedValueOnce(omitted);
    }
    request.mockResolvedValueOnce({
      messages: [prompt, reply],
      sessionInfo: settled,
      deltaCursor: "cursor-3",
    });
    const finish = () =>
      emit(state, runId, {
        state: "final",
        seq: 2,
        message: keyed
          ? reply
          : { role: "assistant", content: [{ type: "text", text: answer }], stopReason: "stop" },
      });
    if (alreadyFinished) {
      finish();
    }
    const loading = loadChatHistory(state);
    await started.promise;
    if (!alreadyFinished) {
      persist(obsolete);
    }
    if (persistAt === "during fresh read") {
      persist(reply);
    }
    if (!alreadyFinished) {
      finish();
    }
    const displayed = () => renderedText(state).filter((text) => text === answer);
    const stale = () =>
      getChatSessionProjection(state).entries.filter((entry) => entry.identity?.id === "obsolete");
    expect(stale()).toHaveLength(1);
    expect(state.chatRunId).toBeNull();
    expect(getChatSessionProjection(state).runs[runId]?.status).toBe("completed");
    expect(displayed()).toEqual([answer]);
    expect(readChatHistoryCursor(state)).toBe("cursor-1");
    const replacement = superseded && loadChatHistory(state, { supersedeInFlight: true });
    fresh.resolve(omitted);
    await Promise.all([loading, replacement]);
    expect(stale()).toHaveLength(0);
    expect(displayed()).toEqual(alreadyFinished ? [] : [answer]);
    expect(state.currentSessionId).toBe("session-1");
    expect(readChatHistoryCursor(state)).toBe("cursor-2");
    await loadChatHistory(state);
    expect(displayed()).toEqual([answer]);
    expect(
      getChatSessionProjection(state).entries.filter((entry) => entry.identity?.id === "reply"),
    ).toHaveLength(1);
    expect(readChatHistoryCursor(state)).toBe("cursor-3");
    expect(request.mock.calls.map(([, params]) => (params as { cursor?: string }).cursor)).toEqual([
      "cursor-1",
      undefined,
      ...(superseded ? ["cursor-1", undefined] : []),
      "cursor-2",
    ]);
  },
);
