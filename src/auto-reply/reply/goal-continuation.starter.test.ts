import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { rotateAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import {
  retireSessionControllerInput,
  sessionControllerMailboxes,
} from "../../sessions/session-controller.mailbox.js";
import {
  bindCreatedGoalContinuation,
  readGoalStarter,
  recordGoalStarter,
  releaseCompletedGoalContinuation,
} from "./goal-continuation-return.js";
import {
  BASE_SOURCE_KEY,
  bindBaseSource,
  entry,
  operations,
  person,
  retainedGoal,
} from "./goal-continuation.test-support.js";

// mock-isolation: Child custody is supplied without restoring the process registry.
vi.mock("../../agents/subagents/registry/subagent-registry.js", () => ({
  listUnsettledRequesterChildren: vi.fn(async () => []),
}));
// mock-isolation: This owner test reads a fixed session row without opening a database.
vi.mock("../../config/sessions/session-entry-read-runtime.js", () => ({
  readSessionEntryReadOnlyInWorker: vi.fn(),
}));
// mock-isolation: Queue insertion is not under test; real draining is covered by server.stop-ownerless-work.
vi.mock("./queue/enqueue.js", () => ({
  enqueueFollowupRun: vi.fn(() => true),
}));

const sessionKey = "agent:main:goal";
const goal = (goalId: string) => ({ sessionKey, goalId });

beforeEach(() => {
  // A restart forgets every Goal's starter; each test starts from that state.
  rotateAgentEventLifecycleGeneration();
  vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue(entry());
});
afterEach(async () => {
  for (const mailbox of sessionControllerMailboxes()) {
    if (mailbox.key === sessionKey || mailbox.key === BASE_SOURCE_KEY) {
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

it("answers only for the exact Goal its starter started", () => {
  const carol = person("carol");
  recordGoalStarter(goal("goal-1"), carol);
  expect(readGoalStarter(goal("goal-1"))).toBe(carol);
  expect(readGoalStarter(goal("goal-2"))).toBeUndefined();
  expect(readGoalStarter({ sessionKey: "agent:main:other", goalId: "goal-1" })).toBeUndefined();
});

it("gives each new Goal its own starter and keeps the earlier Goal's for its running turn", () => {
  const carol = person("carol");
  const alice = person("alice");
  recordGoalStarter(goal("goal-1"), carol);
  // A successor created while goal-1's turn still runs, by a turn with no person, then by alice.
  recordGoalStarter(goal("goal-2"), undefined);
  expect(readGoalStarter(goal("goal-2"))).toBeUndefined();
  recordGoalStarter(goal("goal-3"), alice);
  expect(readGoalStarter(goal("goal-1"))).toBe(carol);
  expect(readGoalStarter(goal("goal-3"))).toBe(alice);
});

it("keeps the starter while the completing turn runs, and forgets it on restart", () => {
  const carol = person("carol");
  recordGoalStarter(goal("goal-1"), carol);
  // update_goal complete runs inside a goal turn; its starter can still stop that turn.
  releaseCompletedGoalContinuation({
    sessionKey,
    agentId: "main",
    storePath: "/x",
    goalId: "goal-1",
  });
  expect(readGoalStarter(goal("goal-1"))).toBe(carol);
  rotateAgentEventLifecycleGeneration();
  expect(readGoalStarter(goal("goal-1"))).toBeUndefined();
});

it("records the person whose turn created the Goal with create_goal", () => {
  const f = retainedGoal();
  const dave = person("dave");
  // The turn's own authority (a different person here) is never the Goal's starter.
  f.params.base.operatorAuthority = person("erin");
  bindBaseSource(f, dave);
  f.params.initialGoalId = undefined;
  f.retain(() => {
    bindCreatedGoalContinuation({
      runId: f.params.sourceRunId,
      sessionKey: f.params.sessionKey,
      agentId: "main",
      storePath: f.params.storePath,
      goalId: "created-goal",
    });
  });
  expect(readGoalStarter(goal("created-goal"))).toBe(dave);
});
