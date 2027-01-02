/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { requestedPayload } from "../../app/question-prompt.test-support.ts";
import { setQuestionPromptClient, type QuestionPromptState } from "../../app/question-prompt.ts";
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
  const { questionPromptState } = getPaneTestRuntime(pane) as unknown as {
    questionPromptState: QuestionPromptState;
  };
  setQuestionPromptClient(questionPromptState, pane.state.client);
  emitGatewayEvent("question.requested", requestedPayload({ sessionKey: asker.key }));
  const requester = () =>
    [...questionPromptState.prompts.values()].map((prompt) => prompt.requesterSessionKey);
  expect(requester()).toEqual([undefined]);
  for (const next of [supervisor.key, undefined]) {
    requesterSessionKey = next;
    emitGatewayEvent("sessions.changed", {
      sessionKey: asker.key,
      agentId: "main",
      reason: "patch",
    });
    await vi.waitFor(() => expect(requester()).toEqual([next]));
  }
});
