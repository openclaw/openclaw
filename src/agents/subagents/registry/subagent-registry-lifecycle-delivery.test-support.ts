import { expect, it, onTestFinished, vi } from "vitest";
import {
  createSubagentTestGate,
  mutateLifecycleRun,
  readLifecycleRun,
  expectUndefinedFields,
  type CompleteLifecycleRun,
  type LifecycleTestDrivers,
} from "./subagent-registry-lifecycle-controller.test-support.js";
import {
  findAuthorizedSwarmCollectorRequest,
  findSwarmCollectorSession,
  subagentRuns,
} from "./subagent-registry-memory.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import { observeRootWork } from "./subagent-registry.browser-cleanup.test-support.js";

export function registerLifecycleDeliveryReceiptCases({
  createRunEntry,
  createLifecycleController,
  completeRun,
  completeAndJoinCleanup,
}: Pick<LifecycleTestDrivers, "createRunEntry" | "createLifecycleController"> & {
  completeRun: CompleteLifecycleRun;
  completeAndJoinCleanup: CompleteLifecycleRun;
}) {
  it("authorizes and completes both collectors sharing a raw key across agents", async () => {
    const entries = ["main", "research"].map((childAgentId) =>
      createRunEntry({
        runId: `collector-${childAgentId}`,
        childSessionKey: "global",
        childAgentId,
        childSessionIdentity: { sessionId: `session-${childAgentId}` },
        collect: true,
        groupId: "shared-group",
        swarmLaunchIdempotencyKey: `launch-${childAgentId}`,
        expectsCompletionMessage: false,
      }),
    );
    onTestFinished(() => subagentRuns.clear());
    for (const entry of entries) {
      subagentRuns.set(entry.runId, entry);
    }
    const controller = createLifecycleController({
      entry: entries[0]!,
      runs: subagentRuns,
      captureSubagentCompletionReply: vi
        .fn()
        .mockResolvedValueOnce("main result")
        .mockResolvedValueOnce("research result"),
    });
    for (const entry of entries) {
      expect(
        findAuthorizedSwarmCollectorRequest({
          childSessionKey: entry.childSessionKey,
          childAgentId: entry.childAgentId,
          idempotencyKey: entry.swarmLaunchIdempotencyKey,
        }),
      ).toMatchObject({ runId: entry.runId });
      await completeRun(controller, entry, { terminalReply: undefined });
    }
    for (const entry of entries) {
      expect(findSwarmCollectorSession(entry.childSessionKey, entry.childAgentId)).toMatchObject({
        runId: entry.runId,
        collectorCompletion: { status: "done" },
        completion: { resultText: `${entry.childAgentId} result` },
      });
    }
    expect(findSwarmCollectorSession("global")).toBeUndefined();
    subagentRuns.delete(entries[0]!.runId);
    expect(findSwarmCollectorSession("global", "research")).toMatchObject({
      runId: entries[1]!.runId,
      collectorCompletion: { status: "done" },
    });
  });

  const visibleCompletion = {
    triggerCleanup: true,
    terminalReply: { disposition: "visible", text: "final completion reply" },
  } satisfies Parameters<CompleteLifecycleRun>[2];

  it("delivers a restored legacy completion without mutating its unbound child session", async () => {
    const entry = createRunEntry({
      runId: "legacy-completion-without-identity",
      childSessionIdentity: undefined,
      expectsCompletionMessage: true,
    });
    const warn = vi.fn();
    const cleanupBrowserSessionsForLifecycleEnd = vi.fn(async () => {});
    const deliverSubagentResult = vi.fn(async () => {});
    const controller = createLifecycleController({
      entry,
      warn,
      cleanupBrowserSessionsForLifecycleEnd,
      deliverSubagentResult,
    });

    await completeAndJoinCleanup(controller, entry, visibleCompletion);

    expect(deliverSubagentResult).toHaveBeenCalledOnce();
    expect(readLifecycleRun(entry)).toMatchObject({
      execution: { status: "terminal", suppressSessionEffects: true },
      delivery: { status: "delivered", deliveredAt: expect.any(Number) },
      cleanupCompletedAt: expect.any(Number),
    });
    expect(readLifecycleRun(entry).completion?.resultText).toBeUndefined();
    expect(loadSubagentRegistryFromSqlite().get(entry.runId)?.completion).toMatchObject({
      terminalReply: visibleCompletion.terminalReply,
      resultText: "final completion reply",
    });
    expect(readLifecycleRun(entry).childSessionIdentity).toBeUndefined();
    expect(cleanupBrowserSessionsForLifecycleEnd).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps an edit made while the result is being sent", async () => {
    const entry = createRunEntry({ expectsCompletionMessage: true });
    await using sending = createSubagentTestGate();
    const controller = createLifecycleController({
      entry,
      deliverSubagentResult: () => sending.wait(),
    });
    const join = observeRootWork();
    try {
      await completeRun(controller, entry, visibleCompletion);
      await sending.entered;
      await mutateLifecycleRun(entry, (draft) => {
        draft.label = "updated while sending";
        draft.completion = {
          ...draft.completion,
          required: true,
          fallbackResultText: "earlier fallback",
          fallbackCapturedAt: 12_000,
        };
        draft.wakeOnDescendantSettle = true;
      });
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
    } finally {
      sending.release();
      await join();
    }
    const completed = readLifecycleRun(entry);
    expect(completed).toMatchObject({
      label: "updated while sending",
      delivery: { status: "delivered" },
      cleanupCompletedAt: expect.any(Number),
    });
    expectUndefinedFields(completed.completion, ["fallbackResultText", "fallbackCapturedAt"]);
    expectUndefinedFields(completed, ["wakeOnDescendantSettle"]);
  });
}
