// @vitest-environment jsdom
import { expect, it } from "vitest";
import { sessionListResult } from "../../test-helpers/chat-model.ts";
import { handleChatLiveEvent } from "./chat-live-events.runtime.ts";
import { makeChatPageHost } from "./chat-pending-inputs.test-support.ts";
import { createProps } from "./chat-thread.test-support.ts";
import { buildCachedChatItems, resetChatThreadState } from "./chat-thread.ts";
import { adoptStartedChatRun, reconcileChatRunLifecycle } from "./run-lifecycle.ts";
import type { AgentEventPayload } from "./tool-stream-contract.ts";
import { handleAgentEvent } from "./tool-stream.ts";

it("freezes the live-start selection until settlement without guessing from replay", () => {
  resetChatThreadState();
  const sessionKey = "agent:main:main";
  const roster = (model: string) =>
    sessionListResult(0, [
      {
        key: sessionKey,
        kind: "direct",
        modelProvider: "demo",
        model,
      },
    ]);
  const input = (id: string) => ({
    role: "user",
    content: id,
    __openclaw: { id, idempotencyKey: id + ":user" },
  });
  const state = makeChatPageHost({
    requestHandlers: {},
    sessionKey,
    sessionsResult: roster("b"),
    chatRunId: "first",
    chatMessages: [
      { role: "assistant", content: "A answered", provider: "demo", model: "a" },
      input("first"),
    ],
  });
  let seq = 0;
  const start = (runId: string): AgentEventPayload => ({
    sessionKey,
    runId,
    stream: "lifecycle",
    seq: ++seq,
    ts: seq,
    data: { phase: "start" },
  });
  const emit = (payload: AgentEventPayload) =>
    handleChatLiveEvent(state, { type: "event", event: "agent", payload });
  const labels = () =>
    buildCachedChatItems(
      createProps({
        paneId: "model-notice-lifecycle",
        messages: state.chatMessages,
        runId: state.chatRunId,
        runActive: Boolean(state.chatRunId),
        expectedModel:
          state.chatExpectedModel?.runId === state.chatRunId
            ? state.chatExpectedModel?.model
            : undefined,
      }),
    ).flatMap((item) => (item.kind === "notice" && item.modelChange ? [item.label] : []));

  emit(start("first"));
  expect(labels()).toEqual(["Model changed from demo/a to demo/b."]);
  state.sessionsResult = roster("c");
  emit(start("first"));
  emit({ ...start("foreign"), sessionKey: "agent:main:another" });
  state.chatMessages = [...state.chatMessages, input("next")];
  expect(labels()).toEqual(["Model changed from demo/a to demo/b."]);

  reconcileChatRunLifecycle(state, { runId: "first", outcome: "interrupted", clearLocalRun: true });
  expect(labels()).toEqual([]);
  expect(state.chatExpectedModel).toBeUndefined();
  adoptStartedChatRun(state, "next", 2);
  emit(start("next"));
  expect(labels()).toEqual(["Model changed from demo/a to demo/c."]);

  const restored = makeChatPageHost({
    requestHandlers: {},
    sessionKey,
    sessionsResult: roster("d"),
    chatRunId: "next",
    chatMessages: state.chatMessages,
  });
  handleAgentEvent(restored, start("next"), "history");
  expect(restored.chatExpectedModel).toBeUndefined();
  state.chatMessages = [
    ...state.chatMessages,
    {
      role: "assistant",
      content: "B answered instead",
      provider: "demo",
      model: "b",
      __openclaw: { runId: "next" },
    },
  ];
  expect(labels()).toEqual(["Model changed from demo/a to demo/b."]);
});
