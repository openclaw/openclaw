import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { createEnteredGate } from "../../entered-gate.test-support.js";
import type { SubagentRegistryHarness } from "../../subagent-test-fixtures.test-helpers.js";
import type { createSubagentRegistryMockState } from "./subagent-registry.mock-state.test-support.js";

type Fixture = {
  getRegistry: () => SubagentRegistryHarness;
  mocks: Pick<
    ReturnType<typeof createSubagentRegistryMockState>,
    "entries" | "applySessionEntryExactReplacements"
  >;
  mockPendingAgentWait: () => void;
};

export function registerSupersededNativeTimingTest({
  getRegistry,
  mocks,
  mockPendingAgentWait,
}: Fixture) {
  it("does not restore a superseded lifecycle after a successor is released", async () => {
    const mod = getRegistry();
    const childSessionKey = "agent:main:subagent:released-timing-owner";
    mockPendingAgentWait();
    mocks.entries = {
      [childSessionKey]: {
        sessionId: "sess-released-timing-owner",
        lifecycleRevision: "revision-released-timing-owner",
        updatedAt: 1,
      },
    };
    const originalEntry = structuredClone(mocks.entries[childSessionKey]);
    const apply = expectDefined(
      mocks.applySessionEntryExactReplacements.getMockImplementation(),
      "session replacement owner",
    );
    const gate = createEnteredGate();
    mocks.applySessionEntryExactReplacements.mockImplementationOnce(async (params) => {
      await gate.hold();
      return apply(params);
    });
    await mod.registerSubagentRun({
      runId: "run-released-timing-old",
      childSessionKey,
      task: "old timing owner",
    });
    const termination = mod.markSubagentRunTerminated({
      runId: "run-released-timing-old",
      reason: "manual kill",
    });
    try {
      await gate.entered;
      await mod.registerSubagentRun({
        runId: "run-released-timing-new",
        childSessionKey,
        task: "new timing owner",
      });
      await mod.releaseSubagentRun("run-released-timing-new");
    } finally {
      gate.release();
      expect(await termination).toBe(1);
    }
    const oldRun = mod
      .listSubagentRunsForRequester("agent:main:main")
      .find((entry) => entry.runId === "run-released-timing-old");
    expect(oldRun?.killReconciliation?.supersededAt).toBeTypeOf("number");
    expect(mocks.entries[childSessionKey]).toEqual(originalEntry);
  });
}
