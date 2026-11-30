import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import {
  retireSessionControllerInput,
  sessionControllerMailboxes,
} from "../../sessions/session-controller.mailbox.js";
import { bindCreatedGoalContinuation } from "./goal-continuation-return.js";
import { enqueueGoalContinuation } from "./goal-continuation.js";
import {
  BASE_SOURCE_KEY,
  bindBaseSource,
  entry,
  fixture,
  identity,
  operations,
  person,
  queuedStarter,
  retainedGoal,
} from "./goal-continuation.test-support.js";
import { enqueueFollowupRun } from "./queue/enqueue.js";

// mock-isolation: Child custody is supplied without restoring the process registry.
vi.mock("../../agents/subagents/registry/subagent-registry.js", () => ({
  listUnsettledRequesterChildren: vi.fn(async () => []),
}));
// mock-isolation: This owner test reads a fixed session row without opening a database.
vi.mock("../../config/sessions/session-entry-read-runtime.js", () => ({
  readSessionEntryReadOnlyInWorker: vi.fn(),
}));
// mock-isolation: Queue insertion is observed here; real draining is covered by server.stop-ownerless-work.
vi.mock("./queue/enqueue.js", () => ({
  enqueueFollowupRun: vi.fn(() => true),
}));

beforeEach(() => {
  vi.mocked(enqueueFollowupRun).mockClear();
  vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue(entry());
});
afterEach(async () => {
  for (const mailbox of sessionControllerMailboxes()) {
    if (mailbox.key === "agent:main:goal" || mailbox.key === BASE_SOURCE_KEY) {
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

it.each([
  { base: "the turn that started the Goal", startsGoal: true, goalId: undefined, carried: true },
  { base: "an earlier turn of the Goal", startsGoal: false, goalId: "goal-1", carried: true },
  { base: "a turn of a different Goal", startsGoal: false, goalId: "other-goal", carried: false },
  { base: "any other turn", startsGoal: false, goalId: undefined, carried: false },
] as const)("carries the Goal's starter only from $base", async (row) => {
  const f = fixture();
  const carol = person("carol");
  bindBaseSource(f, carol, row.startsGoal);
  if (row.goalId) {
    f.params.base.goalContinuation = { ...identity, goalId: row.goalId };
  }
  expect(await enqueueGoalContinuation(f.params)).toBe(true);
  expect(queuedStarter()).toBe(row.carried ? carol : undefined);
});

it.each([false, true])(
  "applies the same starter rule to a deferred Goal turn (Goal created in the turn: %s)",
  async (created) => {
    const f = retainedGoal();
    const dave = person("dave");
    // The turn's own authority (a different person here) is never the Goal's starter.
    f.params.base.operatorAuthority = person("erin");
    bindBaseSource(f, dave);
    if (created) {
      f.params.initialGoalId = undefined;
      f.params.expectedSession = { ...identity };
    }
    f.retain(() => {
      if (created) {
        bindCreatedGoalContinuation({
          runId: f.params.sourceRunId,
          sessionKey: f.params.sessionKey,
          agentId: "main",
          storePath: f.params.storePath,
          goalId: identity.goalId,
        });
      }
    });
    f.operation.complete();
    expect(f.publish()?.text).toContain("Active goal: Finish the checklist");
    await f.finish();
    // dave's turn did not start the Goal unless it created it, so he is not its starter.
    expect(queuedStarter()).toBe(created ? dave : undefined);
  },
);
