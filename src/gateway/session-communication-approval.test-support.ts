import assert from "node:assert/strict";
import { onTestFinished } from "vitest";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { QuestionManager } from "./question-manager.js";
import type { GatewayBroadcastFn } from "./server-broadcast-types.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { requestSessionCommunicationApproval } from "./session-communication-approval.js";

export function startPeerApprovalForNotification(broadcast: GatewayBroadcastFn) {
  const manager = new QuestionManager(createTestGatewayScheduler());
  const endpoint = {
    agentId: "research",
    sessionKey: "agent:research:recipient",
    storePath: "/sessions",
    entry: undefined,
  };
  const approval = requestSessionCommunicationApproval({
    context: createDirectChatContext({
      getRuntimeConfig: () => ({}),
      broadcast,
      questionManager: manager,
    }),
    approval: { direction: "receive", endpoint },
    source: { ...endpoint, sessionKey: "agent:research:sender" },
    target: endpoint,
    // Use a long synthetic message so the actual notification intent needs a summary.
    message: "This is synthetic peer-message content. ".repeat(6),
    assertCurrent() {},
  });
  const [question] = manager.list();
  assert(question);
  const answer = () => {
    manager.resolve(question.id, { answers: { communication: ["Allow once"] } });
    return approval;
  };
  onTestFinished(async () => {
    try {
      if (manager.isPending(question)) {
        await answer();
      }
    } finally {
      manager.close();
      await manager.drain();
    }
  });
  return { question, answer };
}
