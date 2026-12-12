import { expect, it, vi } from "vitest";
import { createSubagentRunRecord } from "../subagent-test-fixtures.test-helpers.js";
import * as announceDelivery from "./announce/subagent-announce-delivery.js";
import { deliverSubagentCompletions } from "./subagent-completion-inbox.js";
import { buildSubagentCompletionInboxRow } from "./subagent-completion-inbox.kernel.js";

vi.mock("./announce/subagent-announce-delivery.js", { spy: true });

it("settles a completion the requester accepted before a crash without delivering it again", async () => {
  const child = createSubagentRunRecord({
    runId: "accepted-before-crash",
    childSessionKey: "agent:main:subagent:accepted",
    requesterSessionKey: "agent:main:main",
    requesterAgentId: "main",
    expectsCompletionMessage: true,
    execution: { status: "terminal", endedAt: 2, outcome: { status: "ok" } },
  });
  const row = {
    ...buildSubagentCompletionInboxRow(child),
    id: 7,
    state: "appended" as const,
    createdAt: 1,
    attempts: 0,
    nextAttemptAt: null,
  };

  await expect(deliverSubagentCompletions([row])).resolves.toEqual([
    { ids: [7], state: "delivered" },
  ]);
  expect(announceDelivery.deliverSubagentAnnouncement).not.toHaveBeenCalled();
});
