import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import { buildAgentRunTerminalOutcomeFromLifecycleEvent } from "../../agent-run-terminal-outcome.js";
import { prepareSubagentTerminalObservation } from "./subagent-registry-completion-runtime.js";
import { createRunEntry } from "./subagent-registry-lifecycle-controller.test-support.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import {
  isSubagentPaused,
  isSubagentPausedByYield,
  isSubagentPausedOnRateLimit,
} from "./subagent-requester-turn-custody.js";

const NOTICE = "Worker paused on rate limit, resuming at 4:40 AM.";
let state: OpenClawTestState;
beforeAll(async () => {
  state = await createOpenClawTestState({ scenario: "minimal" });
});
afterAll(() => state.cleanup());
beforeEach(() => subagentRuns.clear());

function run(overrides: Partial<SubagentRunRecord> = {}): SubagentRunRecord {
  return createRunEntry({
    runId: "child-run",
    childSessionKey: "agent:main:subagent:child",
    childAgentId: "main",
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    requesterAgentId: "main",
    expectsCompletionMessage: true,
    ...overrides,
  });
}

const failed = buildAgentRunTerminalOutcomeFromLifecycleEvent({
  phase: "error",
  data: { error: "You've hit your session limit · resets 4:40am" },
  endedAt: 5_000,
});

async function observe(
  entry: SubagentRunRecord,
  readRateLimitResume: (() => Promise<{ dueAtMs: number; notice: string } | undefined>) | undefined,
) {
  subagentRuns.set(entry.runId, entry);
  const resumePaused = vi.fn();
  const result = await prepareSubagentTerminalObservation({
    entry,
    terminal: failed,
    yielded: false,
    runs: subagentRuns,
    context: captureOpenClawStateWorkerContext(),
    assertCurrent: () => {},
    clearPending: vi.fn(),
    adoptPaused: async () => false,
    resumePaused,
    ...(readRateLimitResume ? { readRateLimitResume } : {}),
  });
  return { result, resumePaused, row: subagentRuns.get(entry.runId)! };
}

describe("subagent rate-limit pause", () => {
  it("parks the run instead of failing it and tells the parent when it resumes", async () => {
    const { result, resumePaused, row } = await observe(run(), async () => ({
      dueAtMs: 9_000,
      notice: NOTICE,
    }));
    expect(result).toBeUndefined();
    expect(row.pauseReason).toBe("rate_limit_resume");
    expect(row.waitForMessage).toBe(true);
    expect(row.execution.outcome).toBeUndefined();
    expect(row.requesterSettleWake?.pauseNotice?.acknowledgment).toBe(NOTICE);
    expect(resumePaused).toHaveBeenCalledTimes(1);
  });

  it("settles as an ordinary failure without a pending record", async () => {
    const { result, row } = await observe(run(), async () => undefined);
    expect(result).toMatchObject({ reason: "subagent-error", outcome: { status: "error" } });
    expect(row.pauseReason).toBeUndefined();
  });

  it("settles as an ordinary failure when the registry cannot read records", async () => {
    const { result } = await observe(run(), undefined);
    expect(result?.outcome.status).toBe("error");
  });

  it("never defers a collector or a killed run", async () => {
    const read = async () => ({ dueAtMs: 9_000, notice: NOTICE });
    expect((await observe(run({ collect: true }), read)).result?.outcome.status).toBe("error");
    const killed = await observe(
      run({ runId: "killed", killIntent: { requestedAt: 2_000, reason: "stop" } }),
      read,
    );
    expect(killed.result?.outcome.status).toBe("error");
    expect(killed.row.pauseReason).toBeUndefined();
  });

  it("keeps the two pause reasons distinct but both count as paused", () => {
    const yielded = { pauseReason: "sessions_yield" as const };
    const limited = { pauseReason: "rate_limit_resume" as const };
    expect(isSubagentPausedByYield(yielded)).toBe(true);
    expect(isSubagentPausedByYield(limited)).toBe(false);
    expect(isSubagentPausedOnRateLimit(limited)).toBe(true);
    expect(isSubagentPaused(yielded) && isSubagentPaused(limited)).toBe(true);
    expect(isSubagentPaused({})).toBe(false);
  });
});
