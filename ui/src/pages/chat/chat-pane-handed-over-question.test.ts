/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { requestedPayload } from "../../app/question-prompt.test-support.ts";
import {
  createQuestionPromptState,
  disposeQuestionPromptState,
  handleQuestionPromptEvent,
  listQuestionPrompts,
  refreshPendingQuestionsWithRetry,
  setQuestionPromptClient,
} from "../../app/question-prompt.ts";
import { createMountedPanes, refreshPane } from "./chat-pane-mounted.test-support.ts";
import { getPaneTestRuntime } from "./chat-pane.test-support.ts";
import { useTranscriptDom } from "./components/chat-transcript.test-support.ts";

useTranscriptDom();

it("rereads an open question when its chat is handed over or taken back", async () => {
  const supervisor: GatewaySessionRow = {
    key: "agent:main:dashboard:supervisor",
    agentId: "main",
    sessionId: "supervisor",
    kind: "direct",
    updatedAt: 1,
  };
  const asker = { ...supervisor, key: "agent:main:dashboard:asker", sessionId: "asker" };
  let requesterSessionKey: string | undefined;
  const list = vi.fn(async () => ({
    questions: [
      requestedPayload({
        sessionKey: asker.key,
        ...(requesterSessionKey ? { requesterSessionKey } : {}),
      }),
    ],
  }));
  const { sessions, mount, emitGatewayEvent } = createMountedPanes(
    [supervisor, asker],
    "main",
    undefined,
    { "question.list": list },
  );
  await sessions.refresh({ agentId: "main", force: true });
  const pane = mount(supervisor.key);
  await refreshPane(pane);
  const { questionPromptState } = getPaneTestRuntime(pane);
  setQuestionPromptClient(questionPromptState, pane.state.client);
  emitGatewayEvent("question.requested", requestedPayload({ sessionKey: asker.key }));
  const requester = () =>
    [...questionPromptState.prompts.values()].map((prompt) => prompt.requesterSessionKey);
  expect(requester()).toEqual([undefined]);
  for (const [next, change] of [
    [supervisor.key, { sessionKey: asker.key, reason: "patch", catalogChanged: true }],
    [undefined, { sessionKey: asker.key, reason: "goal", catalogChanged: true }],
    [supervisor.key, { reason: "update" }],
    [undefined, { reason: "update" }],
  ] as const) {
    requesterSessionKey = next;
    emitGatewayEvent("sessions.changed", { agentId: "main", ...change });
    await vi.waitFor(() => expect(requester()).toEqual([next]));
  }
  const replies: (() => void)[] = [];
  const reads = list.mock.calls.length;
  for (const next of [undefined, supervisor.key]) {
    const answer = {
      questions: [
        requestedPayload({
          sessionKey: asker.key,
          ...(next ? { requesterSessionKey: next } : {}),
        }),
      ],
    };
    list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          replies.push(() => resolve(answer));
        }),
    );
    emitGatewayEvent("sessions.changed", {
      agentId: "main",
      sessionKey: asker.key,
      reason: "patch",
      catalogChanged: true,
    });
  }
  await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(reads + 2));
  requesterSessionKey = supervisor.key;
  replies[0]!();
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  replies[1]!();
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  expect(requester()).toEqual([supervisor.key]);
});

it("rereads questions once per event when the supervisor is archived, deleted or restored", async () => {
  const lead = "agent:main:dashboard:supervisor";
  const asker = "agent:main:dashboard:asker";
  let requesterSessionKey: string | undefined = lead;
  const request = vi.fn(async () => ({
    questions: [
      requestedPayload({
        sessionKey: asker,
        ...(requesterSessionKey ? { requesterSessionKey } : {}),
      }),
    ],
  }));
  const client = { request };
  const states = [createQuestionPromptState(vi.fn()), createQuestionPromptState(vi.fn())];
  const requesters = () =>
    states.map((state) => listQuestionPrompts(state).map((prompt) => prompt.requesterSessionKey));
  const change = (payload: object) => {
    const event = { event: "sessions.changed", payload };
    states.forEach((state) => handleQuestionPromptEvent(state, event));
  };
  for (const state of states) {
    setQuestionPromptClient(state, client);
    refreshPendingQuestionsWithRetry(state, client);
  }
  change({ sessionKey: asker, catalogChanged: true });
  await vi.waitFor(() => expect(requesters()).toEqual([[lead], [lead]]));
  expect(request).toHaveBeenCalledTimes(2);

  for (const [next, payload] of [
    [undefined, { sessionKey: lead, reason: "patch", archived: true }],
    [lead, { sessionKey: lead, reason: "patch", archived: false, catalogChanged: true }],
    [undefined, { sessionKey: lead, reason: "delete" }],
  ] as const) {
    request.mockClear();
    requesterSessionKey = next;
    change(payload);
    await vi.waitFor(() => expect(requesters()).toEqual([[next], [next]]));
    expect(request).toHaveBeenCalledTimes(1);
  }

  request.mockClear();
  change({ sessionKey: lead, reason: "patch", archived: false });
  expect(request).not.toHaveBeenCalled();
  states.forEach(disposeQuestionPromptState);
});
