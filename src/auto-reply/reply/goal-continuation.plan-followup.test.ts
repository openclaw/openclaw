import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addSession, deleteSession, markExited } from "../../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../../agents/bash-process-registry.test-helpers.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_TURN } from "../../cron/scheduled-occurrence.test-support.js";
import {
  sessionControllerMailboxes,
  retireSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { enqueueTurnSuccessor } from "./goal-continuation.js";
import { entry, fixture, identity, normal, operations } from "./goal-continuation.test-support.js";
import { enqueueFollowupRun } from "./queue/enqueue.js";
import { resolveFollowupReplyExpectation } from "./source-reply-delivery-mode.js";

// mock-isolation: Child custody is supplied without restoring the process registry.
vi.mock("../../agents/subagents/registry/subagent-registry.js", () => ({
  listUnsettledRequesterChildren: vi.fn(async () => []),
}));
// mock-isolation: This owner test controls worker publications without opening a database.
vi.mock("../../config/sessions/session-entry-read-runtime.js", () => ({
  readSessionEntryReadOnlyInWorker: vi.fn(),
}));
// mock-isolation: Queue insertion is observed here; real draining is covered by server.chat-goal.
vi.mock("./queue/enqueue.js", () => ({
  enqueueFollowupRun: vi.fn(() => true),
}));

const planned = { ...normal, unfinishedPlanSaved: true as const };
const withoutGoal = (): SessionEntry => ({ ...entry(), goal: undefined });
const planFixture = () => {
  const f = fixture();
  f.params.result = planned;
  return f;
};

beforeEach(() => {
  vi.mocked(enqueueFollowupRun).mockClear();
  vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue(withoutGoal());
});
afterEach(async () => {
  for (const mailbox of sessionControllerMailboxes()) {
    if (mailbox.key === "agent:main:goal") {
      const inputs = [...mailbox.entries];
      inputs.forEach(retireSessionControllerInput);
      await Promise.all(inputs.map((input) => input.settlement.promise));
    }
  }
  for (const operation of operations) {
    operation.complete();
  }
  await Promise.all([...operations].map((operation) => operation.ownerSettlement));
  operations.clear();
});

describe("Plan follow-up after a delivered answer", () => {
  it("queues one hidden follow-up turn for the same transcript", async () => {
    const f = planFixture();
    f.params.base.goalContinuation = identity;
    expect(await enqueueTurnSuccessor({ ...f.params, goalActive: false })).toBe(true);
    const queued = vi.mocked(enqueueFollowupRun).mock.calls[0]![1];
    expect(queued.planFollowup).toEqual({
      sessionId: identity.sessionId,
      lifecycleRevision: identity.lifecycleRevision,
    });
    expect(queued.goalContinuation).toBeUndefined();
    expect(queued.prompt).toContain("still has unfinished steps");
    expect(queued.prompt).toContain("NO_REPLY");
    expect(queued.run.inputProvenance?.sourceTool).toBe("plan_completion_check");
    expect(queued.run.suppressNextUserMessagePersistence).toBe(true);
    expect(queued.disableCollectBatching).toBe(true);
    f.operation.fail("run_failed", new Error("answer delivery failed"));
    f.operation.complete();
    expect(queued.abortSignal?.aborted).toBe(true);
  });

  it.each([
    { sourceExpectation: "result-required", sessionEvent: false },
    { sourceExpectation: "required", sessionEvent: false },
    { sourceExpectation: "required", sessionEvent: true },
  ] as const)(
    "queues the check with an optional reply after a $sourceExpectation source (session event: $sessionEvent)",
    async ({ sourceExpectation, sessionEvent }) => {
      const f = planFixture();
      f.params.base.run.terminalReplyExpectation = sourceExpectation;
      if (sessionEvent) {
        f.params.base.run.internalEventExecution = { onStarted: vi.fn(), onTerminal: vi.fn() };
      }
      expect(await enqueueTurnSuccessor({ ...f.params, goalActive: false })).toBe(true);
      const queued = vi.mocked(enqueueFollowupRun).mock.calls[0]![1];
      expect(queued.run.internalEventExecution).toBeUndefined();
      expect(resolveFollowupReplyExpectation({ queued, config: {} })).toBe("optional");
    },
  );

  it.each([
    "no unfinished plan",
    "already a plan follow-up",
    "optional reply",
    "authored NO_REPLY",
    "scheduled source",
    "active Goal",
    "Stop",
    "session reset",
    "queued user input",
  ] as const)("does not queue a follow-up after %s", async (state) => {
    const f = planFixture();
    const current = withoutGoal();
    if (state === "no unfinished plan") {
      f.params.result = normal;
    }
    if (state === "already a plan follow-up") {
      f.params.base.planFollowup = { sessionId: identity.sessionId };
    }
    if (state === "optional reply") {
      f.params.result = {
        ...planned,
        meta: { ...planned.meta, terminalReplyExpectation: "optional" },
      };
    }
    if (state === "authored NO_REPLY") {
      f.params.result = {
        ...planned,
        meta: { ...planned.meta, terminalReply: { disposition: "silent" } },
      };
    }
    if (state === "scheduled source") {
      f.params.base.run.scheduledAutomation = { ...TEST_SCHEDULED_TURN, job: makeCronJob({}) };
    }
    if (state === "active Goal") {
      current.goal = entry().goal;
    }
    if (state === "Stop") {
      current.abortedLastRun = true;
    }
    if (state === "session reset") {
      current.lifecycleRevision = "revision-3";
    }
    if (state === "queued user input") {
      f.reserveInput();
    }
    vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue(current);
    expect(await enqueueTurnSuccessor({ ...f.params, goalActive: false })).toBe(false);
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });

  it.each([
    { yielded: false, expected: true },
    { yielded: true, expected: false },
  ])("checks work with a running service (yielded: $yielded)", async ({ yielded, expected }) => {
    const { params } = planFixture();
    const command = createProcessSessionFixture({ id: "plan-command", backgrounded: true });
    command.agentId = params.base.run.agentId;
    command.sessionKey = params.sessionKey;
    command.startedByRunId = params.sourceRunId;
    if (yielded) {
      params.result = { ...planned, meta: { ...planned.meta, yielded: true } };
    }
    addSession(command);
    try {
      expect(await enqueueTurnSuccessor({ ...params, goalActive: false })).toBe(expected);
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(expected ? 1 : 0);
    } finally {
      markExited(command, 0, null, "completed");
      deleteSession(command.id);
    }
  });

  it.each([
    { status: "budget_limited", tokensUsed: 50 },
    { status: "usage_limited", tokensUsed: 0 },
    { status: "blocked", tokensUsed: 50 },
    { status: "blocked", tokensUsed: 0, usageLimitedAt: 1 },
  ] as const)(
    "does not bypass a limited admitted Goal with a plan follow-up ($status, $tokensUsed)",
    async (limited) => {
      const f = planFixture();
      const current = entry();
      current.goal = { ...current.goal!, ...limited, tokenBudget: 50 };
      vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue(current);
      expect(
        await enqueueTurnSuccessor({
          ...f.params,
          goalActive: false,
          admittedGoalId: current.goal.id,
        }),
      ).toBe(false);
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
      expect(await enqueueTurnSuccessor({ ...f.params, goalActive: false })).toBe(true);
    },
  );

  it("still checks the plan after an acknowledged compaction successor", async () => {
    const f = planFixture();
    vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue({
      ...withoutGoal(),
      sessionId: "compaction-successor",
    });
    expect(await enqueueTurnSuccessor({ ...f.params, goalActive: false })).toBe(true);
  });

  it("does not let a Goal successor inherit a plan follow-up's admission marker", async () => {
    const f = fixture();
    vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue(entry());
    f.params.base.planFollowup = { sessionId: identity.sessionId };
    expect(await enqueueTurnSuccessor(f.params)).toBe(true);
    const queued = vi.mocked(enqueueFollowupRun).mock.calls[0]![1];
    expect(queued.goalContinuation).toEqual(identity);
    expect(queued.planFollowup).toBeUndefined();
  });
});
