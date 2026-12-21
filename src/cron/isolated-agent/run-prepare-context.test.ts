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
import type { SessionEffectRef } from "../../sessions/session-controller.contracts.js";
import {
  beginSessionEffect,
  captureSessionTarget,
} from "../../sessions/session-controller.lifecycle.js";
import { retireSessionControllerInput } from "../../sessions/session-controller.mailbox.js";
import { removeCronRunContinuationSessionIfIdle } from "../run-continuation-cleanup.js";
import { makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import { prepareCronRunContext } from "./run-prepare-context.js";

const { resolvePreparation } = vi.hoisted(() => ({ resolvePreparation: vi.fn() }));
// mock-isolation: Supply completed preparation; real lease disposal and session admission own the assertion.
vi.mock("./run-prepare.js", () => ({ resolveCronRunPreparation: resolvePreparation }));
// mock-isolation: Continuation deletion is external I/O; admission and resource release stay real.
vi.mock("../run-continuation-cleanup.js", () => ({
  removeCronRunContinuationSessionIfIdle: vi.fn(async () => {}),
}));

function prepareRun({ cancelBeforeExecution = false } = {}) {
  const controller = new AbortController();
  const cancelled = new Error("cancel prepared cron before execution");
  const { registry } = createTestPluginRegistry();
  const record = createPluginRecord({ id: "cron-runtime", status: "loaded" });
  registry.plugins.push(record);
  const instance = new PluginInstance(record.id, { record, registry });
  const snapshot = createModelRuntimeChoiceOwnerFixture({}, () => true, {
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
  const agentSessionKey = "agent:main:cron:cancelled";
  const sessionKey = agentSessionKey + ":run:prepared-run";
  const storePath = "/tmp/cron-lease-owner/openclaw-agent.sqlite";
  let sessionPreparationEffect: SessionEffectRef | undefined;
  resolvePreparation.mockResolvedValue({
    ok: true,
    resources: new AsyncDisposableStack(),
    admission: {
      agentId: "main",
      sessionKey: agentSessionKey,
      storePath,
      signal: controller.signal,
      onInterrupt: () => {},
    },
    prepare: async () => {
      sessionPreparationEffect = await beginSessionEffect({
        target: captureSessionTarget({
          storeScope: storePath,
          sessionKey,
          aliases: [agentSessionKey],
          incarnation: "prepared-run",
        }),
        signal: controller.signal,
      });
      expect(instance.retainedWorkCount).toBe(1);
      if (cancelBeforeExecution) {
        controller.abort(cancelled);
      }
      return {
        ok: true,
        context: {
          preparedModelRuntimeLease: lease,
          sessionPreparationEffect,
          runContinuationSession: {},
          runSessionKey: sessionKey,
          runSessionId: "prepared-run",
          cronSession: { storePath },
        },
      };
    },
  });
  const run = (
    runPrepared: NonNullable<Parameters<typeof prepareCronRunContext>[0]["runPrepared"]>,
  ) =>
    prepareCronRunContext({
      input: makeIsolatedAgentParamsFixture(),
      isFastTestEnv: true,
      onLifecycleInterrupt: () => {},
      runPrepared,
    });
  return {
    instance,
    sessionKey,
    storePath,
    cancelled,
    run,
    async [Symbol.asyncDispose]() {
      sessionPreparationEffect?.release();
      await lease[Symbol.asyncDispose]();
      await releasePublication();
    },
  };
}

it("releases the selected plugin generation when cancelled before session execution", async () => {
  await using fixture = prepareRun({ cancelBeforeExecution: true });
  const runPrepared = vi.fn();
  await expect(fixture.run(runPrepared)).rejects.toThrow(fixture.cancelled);
  expect(runPrepared).not.toHaveBeenCalled();
  expect(fixture.instance.retainedWorkCount).toBe(0);
});

it("releases the cron model lease on restart while an exec follow-up remains queued", async () => {
  await using fixture = prepareRun();
  const { sessionKey, storePath, instance } = fixture;
  const followup = createQueueTestRun(
    { prompt: "exec finished" },
    { agentId: "main", sessionKey, sessionId: "prepared-run" },
  );
  const dispatch = vi.fn(async () => {});
  vi.mocked(removeCronRunContinuationSessionIfIdle).mockClear();
  const queued = Promise.withResolvers<void>();
  const run = fixture.run(async () => {
    expect(
      enqueueFollowupRun(
        sessionKey,
        followup,
        { mode: "followup", debounceMs: 0 },
        "none",
        dispatch,
        true,
        { storePath },
      ),
    ).toBe(true);
    markGatewayRestartDraining();
    queued.resolve();
    return { status: "error", error: "aborted for restart" };
  });
  try {
    await Promise.race([queued.promise, run]);
    await nextTurn();
    expect(followup.controllerInput?.phase).toBe("waiting");
    expect(instance.retainedWorkCount).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
    expect(removeCronRunContinuationSessionIfIdle).not.toHaveBeenCalled();
  } finally {
    if (followup.controllerInput) {
      retireSessionControllerInput(followup.controllerInput);
    }
    resetGatewayWorkAdmission();
    await run;
  }
});
