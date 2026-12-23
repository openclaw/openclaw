import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { createModelRuntimeChoiceOwnerFixture } from "../../agents/model-runtime-choice.test-support.js";
import {
  createPreparedModelRuntimeLease,
  ownPreparedPluginGeneration,
} from "../../agents/prepared-model-runtime.plugin-lifetime.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import { enqueueFollowupRun } from "../../auto-reply/reply/queue/enqueue.js";
import { PluginInstance } from "../../plugins/plugin-instance.js";
import { createTestPluginRegistry } from "../../plugins/registry-runtime.test-helpers.js";
import { createPluginRecord } from "../../plugins/status.test-helpers.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { isSessionControllerWorkActive } from "../../sessions/session-controller.lifecycle.js";
import { retireSessionControllerInput } from "../../sessions/session-controller.mailbox.js";
import { makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./run.suite-helpers.js";
import {
  acquirePreparedModelRuntimeMock,
  removeCronRunContinuationSessionIfIdleMock,
} from "./run.test-harness.js";

const { prepareCronRunContext } = await import("./run-prepare-context.js");
const sessionState = await import("./run-session-state.js");

setupRunCronIsolatedAgentTurnSuite({ fast: true });

function prepareRun(cancelBeforeExecution = false) {
  const controller = new AbortController();
  const cancelled = new Error("cancel prepared cron before execution");
  const input = makeIsolatedAgentParamsFixture({ abortSignal: controller.signal });
  const { registry } = createTestPluginRegistry();
  const record = createPluginRecord({ id: "cron-runtime", status: "loaded" });
  registry.plugins.push(record);
  const instance = new PluginInstance(record.id, { record, registry });
  const snapshot = createModelRuntimeChoiceOwnerFixture(input.cfg, () => true, {
    pluginRegistry: registry,
  });
  const generation = {
    pluginRegistry: registry,
    pluginMetadataSnapshot: snapshot.metadataSnapshot,
    remoteCatalog: null,
    inlineProviderModels: [],
    configuredCatalogEntries: [],
  };
  const releasePublication = ownPreparedPluginGeneration(generation).retain();
  const lease = createPreparedModelRuntimeLease(snapshot, generation);
  lease.run(instance.wrap(() => undefined));
  acquirePreparedModelRuntimeMock.mockResolvedValue(lease);

  const continuation = vi.spyOn(sessionState, "createCronRunContinuationSession").mockReturnValue({
    initialize: async () => {
      expect(instance.retainedWorkCount).toBe(1);
      if (cancelBeforeExecution) {
        controller.abort(cancelled);
      }
    },
    sync: async () => {},
    seal: async () => {},
    recordScheduledMemoryParent: async () => {},
  });
  const cleanupState: Array<{ admitted: boolean; retainedWork: number }> = [];
  removeCronRunContinuationSessionIfIdleMock.mockImplementation(async (sessionKey) => {
    cleanupState.push({
      admitted: isSessionControllerWorkActive("/tmp/store.json", [sessionKey]),
      retainedWork: instance.retainedWorkCount,
    });
  });
  return {
    input,
    instance,
    cancelled,
    cleanupState,
    async [Symbol.asyncDispose]() {
      continuation.mockRestore();
      await lease[Symbol.asyncDispose]();
      await releasePublication();
    },
  };
}

it("releases the selected plugin generation when cancelled before session execution", async () => {
  await using fixture = prepareRun(true);
  const { input, instance, cancelled, cleanupState } = fixture;
  const runPrepared = vi.fn();
  await expect(
    prepareCronRunContext({
      input,
      isFastTestEnv: true,
      onLifecycleInterrupt: () => {},
      runPrepared,
    }),
  ).rejects.toThrow(cancelled);
  expect(runPrepared).not.toHaveBeenCalled();
  expect(instance.retainedWorkCount).toBe(0);
  expect(cleanupState).toEqual([{ admitted: false, retainedWork: 1 }]);
});

it("releases the cron model lease on restart while an exec follow-up remains queued", async () => {
  await using fixture = prepareRun();
  const { input, instance, cleanupState } = fixture;
  const queued = Promise.withResolvers<ReturnType<typeof createQueueTestRun>>();
  const dispatch = vi.fn(async () => {});
  let followup: ReturnType<typeof createQueueTestRun> | undefined;
  const run = prepareCronRunContext({
    input,
    isFastTestEnv: true,
    onLifecycleInterrupt: () => {},
    runPrepared: async ({ agentId, runSessionKey, runSessionId, cronSession }) => {
      followup = createQueueTestRun(
        { prompt: "exec finished" },
        { agentId, sessionKey: runSessionKey, sessionId: runSessionId },
      );
      expect(
        enqueueFollowupRun(
          runSessionKey,
          followup,
          { mode: "followup", debounceMs: 0 },
          "none",
          dispatch,
          true,
          { storePath: cronSession.storePath },
        ),
      ).toBe(true);
      markGatewayRestartDraining();
      queued.resolve(followup);
      return { status: "error", error: "aborted for restart" };
    },
  });
  try {
    await Promise.race([queued.promise, run]);
    await nextTurn();
    expect(followup?.controllerInput?.phase).toBe("waiting");
    expect(instance.retainedWorkCount).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
    expect(cleanupState).toEqual([]);
  } finally {
    if (followup?.controllerInput) {
      retireSessionControllerInput(followup.controllerInput);
    }
    resetGatewayWorkAdmission();
    await run;
  }
});
