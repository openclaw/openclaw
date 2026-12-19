import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { sqliteWorkerOwnerProbe as probe } from "../../../infra/sqlite-worker-owner-probe.test-support.js";
import * as hookRunnerGlobal from "../../../plugins/hook-runner-global.js";
import { createHookRunner } from "../../../plugins/hooks.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import * as stateWorker from "../../../state/openclaw-state-worker-store.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { createTestCheckpoint, createEnteredGate } from "../../entered-gate.test-support.js";
import { createSubagentRegistryContextCleanup } from "../registry/subagent-registry-context-cleanup.js";
import * as registryDeps from "../registry/subagent-registry-deps.js";
import { subagentRegistryLog } from "../registry/subagent-registry-lifecycle-log.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { loadSubagentRegistryFromSqlite } from "../registry/subagent-registry-state.fixture.test-support.js";
import { isSameSubagentRunOwner } from "../registry/subagent-run-generation.js";
import { mutateRequesterCompletionBatch } from "./subagent-completion-admission.store.js";
import {
  currentCompletionRun,
  admitCompletionFixtureDatabase,
  armRequesterWake,
  records,
  seedSubagentCompletionDelivery,
} from "./subagent-completion-admission.test-helpers.js";

vi.mock("../registry/subagent-registry.js", () => ({ resumeSubagentRun: vi.fn() }));

it.each(["transition", "complete"] as const)(
  "publishes a requester wake %s before recording its concurrent ended hook",
  async (operation) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const input = armRequesterWake(records());
      await admitCompletionFixtureDatabase();
      seedSubagentCompletionDelivery({ subagent: input.subagent });
      subagentRuns.set(input.subagent.runId, input.subagent);
      const registry = createEmptyPluginRegistry();
      registry.typedHooks.push({
        pluginId: "test",
        hookName: "subagent_ended",
        source: "test",
        handler: async () => {},
      });
      const hookRunner = createHookRunner(registry);
      const hookReached = createTestCheckpoint();
      const runtime = vi
        .spyOn(registryDeps, "loadSubagentRegistryPluginRuntimeHandle")
        .mockResolvedValue(registry);
      const hooks = vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockImplementation(() => {
        hookReached.resolve();
        return hookRunner;
      });
      using warn = vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
      const cleanup = createSubagentRegistryContextCleanup({
        isEndedHookOwnerCurrent: (entry) =>
          isSameSubagentRunOwner(subagentRuns.get(entry.runId), entry),
      });
      const acknowledgementGate = createEnteredGate();
      const worker = probe.command(stateWorker, async (command, executeOptions, scope) => {
        const receipt = await scope.execute(command, executeOptions);
        if (command.type === "sessionDelivery.mutateSubagentCompletion") {
          await acknowledgementGate.hold();
        }
        return receipt;
      });
      const publication = mutateRequesterCompletionBatch({
        entries: [input.subagent],
        operation:
          operation === "complete"
            ? { kind: "complete" }
            : {
                kind: "transition",
                state: { status: "dispatching", attemptCount: 1, rearmGeneration: 1 },
              },
        context: captureOpenClawStateWorkerContext(),
        assertCurrent: () => {
          if (subagentRuns.get(input.subagent.runId) !== input.subagent) {
            throw new Error("Requester wake lost its registered owner");
          }
        },
        onCommitted: () => {},
        onPublished: () => {},
      });
      let hook: Promise<void> | undefined;
      try {
        await acknowledgementGate.waitForEntry(
          publication,
          "Requester wake returned before its held acknowledgement",
        );
        hook = cleanup.emitSubagentEndedHookForRun({ entry: input.subagent });
        await hookReached.waitBefore(hook, "Ended hook returned before reaching its producer");
        expect.soft(input.subagent.endedHookEmittedAt).toBeUndefined();
        acknowledgementGate.release();
        await expect(publication).resolves.toEqual({ applied: true, publication: "published" });
        await hook;
        expect(currentCompletionRun(input).endedHookEmittedAt).toEqual(expect.any(Number));
        const stored = loadSubagentRegistryFromSqlite().get(input.subagent.runId);
        expect(stored?.endedHookEmittedAt).toBe(currentCompletionRun(input).endedHookEmittedAt);
        if (operation === "complete") {
          expect(currentCompletionRun(input).requesterSettleWake).toBeUndefined();
          expect(stored?.requesterSettleWake).toBeUndefined();
        } else {
          expect(currentCompletionRun(input).requesterSettleWake).toMatchObject({
            status: "dispatching",
            attemptCount: 1,
            rearmGeneration: 1,
          });
          expect(stored?.requesterSettleWake).toEqual(
            currentCompletionRun(input).requesterSettleWake,
          );
        }
        expect(warn).not.toHaveBeenCalled();
      } finally {
        acknowledgementGate.release();
        await Promise.allSettled([publication, ...(hook ? [hook] : [])]);
        worker.mockRestore();
        hooks.mockRestore();
        runtime.mockRestore();
        subagentRuns.delete(input.subagent.runId);
      }
    });
  },
);
