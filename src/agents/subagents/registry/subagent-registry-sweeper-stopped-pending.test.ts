import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../../../config/config.js";
import { resetGatewayWorkAdmission } from "../../../process/gateway-work-admission.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import * as requesterSessions from "../announce/subagent-announce-delivery.runtime.js";
import {
  createArchivedSubagentSweeperRun,
  createSubagentSweeperHarness,
  createSubagentSweeperRun,
} from "./subagent-registry-sweeper.test-support.js";

const withSweeperState = (run: () => Promise<void>) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const reads = vi
      .spyOn(requesterSessions, "loadRequesterSessionEntry")
      .mockImplementation(async (sessionKey, agentId) => ({
        cfg: getRuntimeConfig(),
        agentId: agentId ?? "main",
        canonicalKey: sessionKey,
        entry: { ...createSubagentSweeperRun().childSessionIdentity!, updatedAt: Date.now() },
      }));
    try {
      await run();
    } finally {
      reads.mockRestore();
    }
  });

beforeEach(() => {
  resetGatewayWorkAdmission();
  vi.useFakeTimers();
});
afterEach(() => {
  resetGatewayWorkAdmission();
  vi.useRealTimers();
});

const stopped = {
  endedReason: "subagent-killed",
  expectsCompletionMessage: true,
  suppressCompletionDelivery: true,
  cleanupCompletedAt: undefined,
  cleanupHandled: false,
  completion: { required: true, resultText: null, capturedAt: Date.now() - 20_000 },
  execution: {
    status: "terminal",
    endedAt: Date.now() - 2 * 60 * 60_000,
    outcome: { status: "error", error: "killed" },
  },
  archiveAtMs: Date.now() - 60 * 60_000,
} as const;

it.each([
  ["whose delivery Stop already closed", { status: "not_required" }],
  [
    "whose failed clean-up left a prepared reply waiting",
    { status: "pending", createdAt: Date.now() - 2 * 60 * 60_000, payload: { task: "lead" } },
  ],
])("removes a stopped subagent %s once its retention ends", async (_name, delivery) => {
  await withSweeperState(async () => {
    const entry = createArchivedSubagentSweeperRun({
      ...stopped,
      delivery,
    } as Parameters<typeof createArchivedSubagentSweeperRun>[0]);
    const { sweeper, runs } = createSubagentSweeperHarness(entry);
    await sweeper.sweepOnce();
    expect(runs.has(entry.runId)).toBe(false);
  });
});
