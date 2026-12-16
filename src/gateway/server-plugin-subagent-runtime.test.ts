import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import { withReleasableExecutionCapacity } from "../agents/embedded-agent-runner/run/execution-capacity.js";
import { FailoverError } from "../agents/failover-error.js";
import type { runIsolatedCompletion } from "../agents/isolated-completion.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import {
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
  type OpenClawConfig,
} from "../config/config.js";
import {
  getOwnedSessionTranscriptWriterFence,
  withOwnedSessionTranscriptWrites,
} from "../config/sessions/transcript-write-context.js";
import { bindScheduledExecutionContext } from "../cron/execution-context-registry.js";
import { buildScheduledExecutionContext } from "../cron/execution-context.js";
import {
  areDiagnosticsEnabledForProcess,
  getInternalDiagnosticEventSequence,
  onInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
} from "../infra/diagnostic-events.js";
import { runBeforeAgentReplyForTurn } from "../plugins/before-agent-reply.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import {
  withPluginRuntimeGatewayRequestScope,
  withPluginRuntimePluginScope,
} from "../plugins/runtime/gateway-request-scope.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import * as commandQueue from "../process/command-queue.js";
import { resetCommandQueueStateForTest } from "../process/command-queue.test-support.js";
import { CommandLane } from "../process/lanes.js";
import { createSessionControllerWatchdog } from "../sessions/session-controller.watchdog.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import {
  createDreamingHookFixture,
  DREAMING_TEST_DECLARATION,
  DREAMING_TEST_PROMPT,
} from "../test-utils/dreaming-hook.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import type { GatewayRequestContext, GatewayRequestOptions } from "./server-methods/types.js";
import * as inProcessDispatch from "./server-plugin-in-process-dispatch.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import {
  createGatewaySubagentRuntime,
  resolvePluginSubagentOverridePolicies,
} from "./server-plugin-subagent-runtime.js";
import { createParentTranscriptWriteContext } from "./server-plugin-transcript.test-support.js";
const isolated = vi.hoisted(() => vi.fn<typeof runIsolatedCompletion>());
const normalizeProviderModelIdWithRuntime = vi.hoisted(() =>
  vi.fn<(params: { provider: string; context: { modelId: string } }) => string | undefined>(
    () => undefined,
  ),
);
vi.mock("../agents/isolated-completion.js", () => ({ runIsolatedCompletion: isolated }));
vi.mock("../agents/provider-model-normalization.runtime.js", () => ({
  normalizeProviderModelIdWithRuntime,
}));
const PLUGIN_ID = "test-completion";
type CompleteParams = Parameters<PluginRuntime["subagent"]["complete"]>[0];
let config: OpenClawConfig;
let context: GatewayRequestContext | undefined;
let lifetime: AbortController;
function createRuntime() {
  return createGatewaySubagentRuntime(
    () => context,
    resolvePluginSubagentOverridePolicies(config),
    lifetime.signal,
  );
}
function complete(runtime: PluginRuntime["subagent"], params: Partial<CompleteParams> = {}) {
  return withPluginRuntimePluginScope({ pluginId: PLUGIN_ID }, () =>
    runtime.complete({ agentId: "research", message: "Review these notes", ...params }),
  );
}
function completeScoped(
  client: GatewayRequestOptions["client"],
  params: Partial<CompleteParams> = {},
) {
  const runtime = createRuntime();
  return withPluginRuntimeGatewayRequestScope(
    { pluginId: PLUGIN_ID, client, isWebchatConnect: () => false },
    () => runtime.complete({ agentId: "research", message: "Review these notes", ...params }),
  );
}
const operatorProfile = {
  profileId: "completion-operator",
  displayName: "Completion operator",
  hasAvatar: false,
  updatedAt: 1,
};
function restrictOperatorAgents() {
  config.gateway = {
    roles: {
      default: "limited",
      definitions: {
        limited: { agents: ["main"], scopes: ["operator.write"], sessions: { others: "none" } },
      },
    },
  };
}
function blockSubagentSlots(count: number) {
  const gate = createDeferred();
  const work = Array.from({ length: count }, () =>
    commandQueue.enqueueCommandInLane(CommandLane.Subagent, () => gate.promise),
  );
  return { release: () => gate.resolve(), settled: () => Promise.all(work) };
}

beforeEach(() => {
  resetCommandQueueStateForTest();
  commandQueue.setCommandLaneConcurrency(CommandLane.Subagent, 3);
  normalizeProviderModelIdWithRuntime.mockReset().mockImplementation(() => undefined);
  isolated.mockReset().mockImplementation(async (params) => ({
    text: `${params.agentId}:${params.provider}/${params.model}`,
    provider: params.provider,
    model: params.model,
    owner: { kind: "harness", id: "test-runtime" },
  }));
  config = {
    agents: {
      defaults: { model: "test-provider/global-model" },
      entries: {
        main: { model: "test-provider/main-model" },
        research: { model: "test-provider/research-model@research-profile" },
      },
    },
  };
  setRuntimeConfigSnapshot(config);
  context = { getRuntimeConfig: () => config } as GatewayRequestContext;
  lifetime = new AbortController();
});

afterEach(() => {
  lifetime.abort();
  resetCommandQueueStateForTest();
  resetConfigRuntimeState();
  vi.restoreAllMocks();
});

describe("plugin background completions", () => {
  it.each([
    { phase: "queued", stop: false, fail: false },
    { phase: "running", stop: false, fail: false },
    { phase: "queued", stop: true, fail: false },
    { phase: "running", stop: true, fail: false },
    { phase: "running", stop: true, fail: true },
  ] as const)(
    "owns a $phase Dreaming completion past 360s (Stop=$stop, failure=$fail)",
    async ({ phase, stop, fail }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const parentLane = "dreaming-parent-capacity";
        const fixture = await createDreamingHookFixture(state.workspaceDir, (request) => {
          expect(commandQueue.getCommandLaneSnapshot(parentLane).activeCount).toBe(1);
          return createRuntime().complete(request);
        });
        config = fixture.config;
        const secondWorkspace =
          phase === "running" && !stop ? state.path("second-workspace") : undefined;
        if (secondWorkspace) {
          await fs.cp(
            path.join(state.workspaceDir, "memory"),
            path.join(secondWorkspace, "memory"),
            { recursive: true },
          );
          config.agents!.entries!.other = { workspace: secondWorkspace };
        }
        setRuntimeConfigSnapshot(config);
        initializeGlobalHookRunner(
          createMockPluginRegistry([{ hookName: "before_agent_reply", handler: fixture.handler }]),
        );
        const controller = new AbortController();
        const assertCurrent = () => controller.signal.throwIfAborted();
        const runId = `dreaming-lifecycle-${phase}-${stop}-${fail}`;
        const admission = prepareSystemAgentRunAdmission(
          config,
          runId,
          "main",
          "dreaming-lifecycle",
          assertCurrent,
        );
        const scheduled = buildScheduledExecutionContext(
          {
            id: "dreaming",
            declarationKey: DREAMING_TEST_DECLARATION,
            sessionTarget: "isolated",
            payload: { kind: "agentTurn", message: DREAMING_TEST_PROMPT },
          },
          {
            trigger: "cron",
            occurrence: { runId, executionRevision: "1" },
            agentId: "main",
            runSessionKey: "agent:main:cron:dreaming",
            agentMainSessionKey: "agent:main:main",
            agentSandboxMode: "off",
          },
        );
        if (scheduled.status !== "ready") {
          throw new Error("fixture admission failed");
        }
        const unbind = bindScheduledExecutionContext(admission.operationalRunInstance, {
          ...scheduled.facts,
          assertCurrent,
        });
        const started = createDeferred();
        const queued = createDeferred();
        const finish = createDeferred();
        let completionSignal: AbortSignal | undefined;
        let completionsStarted = 0;
        isolated.mockImplementation(async (params) => {
          completionSignal = params.abortSignal;
          if (++completionsStarted === (secondWorkspace ? 2 : 1)) {
            started.resolve();
          }
          await finish.promise;
          if (fail) {
            throw new Error("late failure must not publish a fallback");
          }
          return {
            text: "late generated diary",
            provider: params.provider,
            model: params.model,
            owner: { kind: "harness", id: "test-runtime" },
          };
        });
        const blockers = blockSubagentSlots(phase === "queued" ? 3 : 0);
        const enqueue = commandQueue.enqueueCommandInLane;
        vi.spyOn(commandQueue, "enqueueCommandInLane").mockImplementation((lane, task, options) =>
          enqueue(lane, task, {
            ...options,
            onQueued: () => {
              options?.onQueued?.();
              if (lane === "subagent") {
                queued.resolve();
              }
            },
          }),
        );
        const watchdog = createSessionControllerWatchdog({
          startedAtMs: Date.now(),
          isCurrent: () => !controller.signal.aborted,
          readPhase: () => (controller.signal.aborted ? "terminal" : "active"),
          requestStop: (effect) => {
            controller.abort(new Error(effect.reason));
            return "settled";
          },
          expireCleanup: () => "settled",
        });
        const pending = withReleasableExecutionCapacity(
          (task) => commandQueue.enqueueCommandInLane(parentLane, task),
          () =>
            withPluginRuntimePluginScope({ pluginId: "memory-core" }, () =>
              runBeforeAgentReplyForTurn({
                runId,
                trigger: "cron",
                assertCurrent,
                signal: controller.signal,
                operationalRunInstance: admission.operationalRunInstance,
                watchdog,
                event: { cleanedBody: DREAMING_TEST_PROMPT },
                context: { agentId: "main", workspaceDir: state.workspaceDir, sessionId: runId },
              }),
            ),
        );
        const settlement = pending.catch((error: unknown) => error);
        try {
          await awaitGateBeforeSettlement(
            phase === "queued" ? queued.promise : started.promise,
            pending,
            "diary did not reach completion boundary",
          );
          const parentCapacityDuringWait =
            commandQueue.getCommandLaneSnapshot(parentLane).activeCount;
          const now = Date.now();
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(now + 370_000);
          if (!stop) {
            expect(watchdog.decide(Date.now()).action).not.toBe("stop");
          }
          if (stop) {
            controller.abort(new Error("user Stop"));
            if (phase === "running") {
              expect(completionSignal?.aborted).toBe(true);
            }
          }
          blockers.release();
          finish.resolve();
          const result = await settlement;
          await blockers.settled();
          if (stop) {
            expect(result).toMatchObject({ message: "user Stop" });
            expect(await fixture.readDreams()).not.toContain("openclaw:dreaming:diary:start");
          } else {
            expect(result).toMatchObject({ handled: true });
            expect(
              await fixture.readDreams(),
              JSON.stringify({
                errors: fixture.logger.error.mock.calls,
                warnings: fixture.logger.warn.mock.calls,
              }),
            ).toContain("late generated diary");
            if (secondWorkspace) {
              expect(await fs.readFile(path.join(secondWorkspace, "DREAMS.md"), "utf8")).toContain(
                "late generated diary",
              );
            }
          }
          expect(parentCapacityDuringWait).toBe(0);
          expect(isolated).toHaveBeenCalledTimes(
            phase === "queued" && stop ? 0 : secondWorkspace ? 2 : 1,
          );
        } finally {
          controller.abort();
          blockers.release();
          finish.resolve();
          await settlement;
          await blockers.settled();
          vi.useRealTimers();
          watchdog.close();
          unbind();
          admission.close();
          resetGlobalHookRunner();
        }
      });
    },
  );

  it("isolates completion from its caller transcript writer", async () => {
    isolated.mockImplementationOnce(async (params) => {
      expect(getOwnedSessionTranscriptWriterFence()).toBeUndefined();
      return {
        text: "Independent completion",
        provider: params.provider,
        model: params.model,
        owner: { kind: "harness", id: "test-runtime" },
      };
    });
    await withOwnedSessionTranscriptWrites(createParentTranscriptWriteContext(), async () => {
      await expect(complete(createRuntime())).resolves.toEqual({
        text: "Independent completion",
      });
      expect(getOwnedSessionTranscriptWriterFence()).toMatchObject({
        expectedWriterRunId: "parent-run",
      });
    });
  });

  it("queues plugin completions behind the configured subagent cap", async () => {
    commandQueue.setCommandLaneConcurrency(CommandLane.Subagent, 1);
    const slot = createDeferred();
    const active = commandQueue.enqueueCommandInLane(CommandLane.Subagent, () => slot.promise);
    const background = "background:core:completion-test";
    commandQueue.publishLaneConfiguration({
      lanes: { [background]: 3 },
      groups: { "background-work": { budget: 3, members: [background] } },
    });
    const backgroundWork = Promise.all(
      Array.from({ length: 3 }, () =>
        commandQueue.enqueueCommandInLane(background, () => slot.promise, {
          priority: "background",
        }),
      ),
    );
    const enqueued = createDeferred();
    const diagnosticsEnabled = areDiagnosticsEnabledForProcess();
    const cursor = getInternalDiagnosticEventSequence();
    let count = 0;
    setDiagnosticsEnabledForProcess(true);
    const stopObserving = onInternalDiagnosticEvent((event) => {
      if (event.type === "queue.lane.enqueue" && event.seq > cursor && ++count === 2) {
        enqueued.resolve();
      }
    });
    const controller = new AbortController();
    const runtime = createRuntime();
    const first = complete(runtime, { signal: controller.signal });
    const second = withPluginRuntimePluginScope({ pluginId: "other-plugin" }, () =>
      runtime.complete({ agentId: "research", message: "Review", signal: controller.signal }),
    );
    try {
      await awaitGateBeforeSettlement(enqueued.promise, Promise.all([first, second]), "not queued");
      expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent)).toMatchObject({
        activeCount: 1,
        queuedCount: 2,
        maxConcurrent: 1,
      });
      expect(isolated).not.toHaveBeenCalled();
    } finally {
      stopObserving();
      setDiagnosticsEnabledForProcess(diagnosticsEnabled);
      controller.abort(new Error("completion cancelled"));
      slot.resolve();
      await Promise.all([
        expect(first).rejects.toThrow("completion cancelled"),
        expect(second).rejects.toThrow("completion cancelled"),
        active,
        backgroundWork,
      ]);
    }
  });

  it.each([
    {
      name: "untrusted plugin",
      subagent: undefined,
      model: "test-provider/override",
    },
    {
      name: "auth profile outside allowlist",
      subagent: { allowModelOverride: true, allowedModels: ["test-provider/override"] },
      model: "test-provider/override@other-profile",
    },
    {
      name: "invalid allowlist",
      subagent: { allowModelOverride: true, allowedModels: ["not-a-model-ref"] },
      model: "test-provider/override",
    },
  ])("applies existing subagent override policy for $name", async ({ subagent, model }) => {
    config.plugins = { entries: { [PLUGIN_ID]: { subagent } } };
    await expect(complete(createRuntime(), { model })).rejects.toThrow(
      /not trusted|not allowlisted|none of the entries/u,
    );
    expect(isolated).not.toHaveBeenCalled();
  });

  it.each(["operator.write", "operator.admin"])(
    "retains request-scoped %s model override authority",
    async (scope) => {
      const result = completeScoped(createSyntheticPluginRuntimeClient({ scopes: [scope] }), {
        model: "test-provider/override",
      });
      if (scope === "operator.admin") {
        await expect(result).resolves.toEqual({ text: "research:test-provider/override" });
      } else {
        await expect(result).rejects.toThrow("override is not authorized");
        expect(isolated).not.toHaveBeenCalled();
      }
    },
  );

  it("requires write scope even when using the agent's default model", async () => {
    await expect(
      completeScoped(createSyntheticPluginRuntimeClient({ scopes: ["operator.read"] })),
    ).rejects.toThrow("missing scope: operator.write");
    expect(isolated).not.toHaveBeenCalled();
  });

  it("keeps operator agent ceilings while admitting genuine background work", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      restrictOperatorAgents();
      const profile = ensureProfileForEmail("completion-ceiling@example.com");
      const client = createSyntheticPluginRuntimeClient({
        scopes: ["operator.write"],
        authenticatedUserProfile: { ...operatorProfile, profileId: profile.id },
      });
      await expect(completeScoped(client)).rejects.toThrow(
        'I did not start a session with agent "research"',
      );
      expect(isolated).not.toHaveBeenCalled();
      await expect(completeScoped(client, { agentId: "main" })).resolves.toEqual({
        text: "main:test-provider/main-model",
      });
      await expect(complete(createRuntime())).resolves.toEqual({
        text: "research:test-provider/research-model",
      });
    });
  });

  it.each([true, false])(
    "preserves the original tool source through isolated model selection (allowed=%s)",
    async (allowed) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        config.gateway = {
          roles: {
            default: "limited",
            definitions: {
              limited: {
                sessions: { others: "none" },
                agents: ["research"],
                scopes: ["operator.write"],
                modelPolicy: {
                  sourceAgent: "research",
                  allow: allowed ? ["test-provider/research-model"] : [],
                },
              },
            },
          },
        };
        const profile = ensureProfileForEmail("completion-model-policy@example.com");
        const source = await prepareGatewayOperatorRunAuthority({
          client: createSyntheticPluginRuntimeClient({
            scopes: ["operator.write"],
            authenticatedUserProfile: { ...operatorProfile, profileId: profile.id },
          }),
          context: { getRuntimeConfig: () => config },
        });
        if (!source) {
          throw new Error("missing operator source");
        }
        try {
          const result = withGatewayToolCallerIdentity(
            {
              agentId: "main",
              sessionKey: "agent:main:completion-source",
              operatorAuthority: source.authority,
            },
            () => complete(createRuntime()),
          );
          if (allowed) {
            await expect(result).resolves.toEqual({
              text: "research:test-provider/research-model",
            });
            expect(isolated.mock.calls[0]?.[0].operatorAuthority).toBe(source.authority);
          } else {
            await expect(result).rejects.toThrow("operator role cannot use this model");
            expect(isolated).not.toHaveBeenCalled();
          }
        } finally {
          source.release();
        }
      });
    },
  );

  it("snapshots the authorized agent and credentials before queued request mutation", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      restrictOperatorAgents();
      const profile = ensureProfileForEmail("completion-mutation@example.com");
      config.agents!.entries!.main!.model = "test-provider/main-model@main-profile";
      const blockers = blockSubagentSlots(3);
      const queued = createDeferred();
      const enqueue = commandQueue.enqueueCommandInLane;
      vi.spyOn(commandQueue, "enqueueCommandInLane").mockImplementation((lane, task, options) =>
        enqueue(lane, task, {
          ...options,
          onQueued: () => {
            options?.onQueued?.();
            if (lane === "subagent") {
              queued.resolve();
            }
          },
        }),
      );
      const runtime = createRuntime();
      const request = { agentId: "main", message: "Review these notes" };
      const result = withPluginRuntimeGatewayRequestScope(
        {
          pluginId: PLUGIN_ID,
          client: createSyntheticPluginRuntimeClient({
            scopes: ["operator.write"],
            authenticatedUserProfile: { ...operatorProfile, profileId: profile.id },
          }),
          isWebchatConnect: () => false,
        },
        () => runtime.complete(request),
      ).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await awaitGateBeforeSettlement(
        queued.promise,
        result,
        "Completion settled before its queue admission",
      );
      expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent).queuedCount).toBe(1);
      request.agentId = "research";
      blockers.release();
      await blockers.settled();
      await expect(result).resolves.toEqual({ value: { text: "main:test-provider/main-model" } });
      expect(isolated).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "main",
          model: "main-model",
          authProfileId: "main-profile",
        }),
      );
    });
  });

  it.each(["runtime retirement", "binding replacement"])(
    "rechecks the host after profile verification awaits during %s",
    async (reason) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        const profile = {
          ...operatorProfile,
          profileId: ensureProfileForEmail("verification-completion@example.test").id,
        };
        const entered = createDeferred();
        const verification = createDeferred();
        const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.write"] });
        client.authenticatedGitHubIdentitySync = async () => {
          entered.resolve();
          await verification.promise;
          client.authenticatedUserProfile = profile;
          return { profileId: profile.profileId, updatedAt: Date.now() };
        };
        const result = completeScoped(client, { agentId: "main" });
        const rejected = expect(result).rejects.toThrow(
          /retired|current gateway instance binding/u,
        );
        await entered.promise;
        if (reason === "runtime retirement") {
          lifetime.abort(new Error("runtime retired"));
        } else {
          context = { getRuntimeConfig: () => config } as GatewayRequestContext;
        }
        verification.resolve();
        await rejected;
        expect(isolated).not.toHaveBeenCalled();
      });
    },
  );

  it.each(["queued", "running"])(
    "rejects %s work after inherited operator tool authority closes",
    async (phase) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        const profile = {
          ...operatorProfile,
          profileId: ensureProfileForEmail("inherited-completion@example.test").id,
        };
        const blockers = blockSubagentSlots(phase === "queued" ? 3 : 0);
        const started = createDeferred();
        const cleanup = createDeferred();
        let runningSignal: AbortSignal | undefined;
        if (phase === "running") {
          isolated.mockImplementationOnce(async (params) => {
            runningSignal = params.abortSignal;
            started.resolve();
            await cleanup.promise;
            return {
              text: "late output",
              provider: params.provider,
              model: params.model,
              owner: { kind: "harness", id: "test-runtime" },
            };
          });
        }
        let rejected: Promise<void> | undefined;
        await inProcessDispatch.withOperatorToolGatewayAuthority(
          { authenticatedUserProfile: profile, scopes: ["operator.write"] },
          async () => {
            const result = complete(createRuntime());
            rejected = expect(result).rejects.toThrow("operator tool invocation authority expired");
            if (phase === "queued") {
              await vi.waitFor(() =>
                expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent).queuedCount).toBe(
                  1,
                ),
              );
            } else {
              await started.promise;
            }
          },
        );
        if (phase === "running") {
          expect(runningSignal?.aborted).toBe(true);
        }
        blockers.release();
        cleanup.resolve();
        await rejected;
        await blockers.settled();
        expect(isolated).toHaveBeenCalledTimes(phase === "queued" ? 0 : 1);
      });
    },
  );

  it("revalidates the captured Gateway before inference after isolated preparation", async () => {
    const preparing = createDeferred();
    const finishPreparation = createDeferred();
    const inference = vi.fn();
    isolated.mockImplementationOnce(async (params) => {
      preparing.resolve();
      await finishPreparation.promise;
      params.assertCurrent?.();
      inference();
      return {
        text: "must not be generated",
        provider: params.provider,
        model: params.model,
        owner: { kind: "harness", id: "test-runtime" },
      };
    });
    const result = complete(createRuntime());
    const rejected = expect(result).rejects.toThrow("current gateway instance binding");
    await preparing.promise;
    context = { getRuntimeConfig: () => config } as GatewayRequestContext;
    finishPreparation.resolve();
    await rejected;
    expect(inference).not.toHaveBeenCalled();
  });

  it.each(["caller cancellation", "runtime retirement", "binding replacement"])(
    "never starts queued inference after %s",
    async (reason) => {
      const blockers = blockSubagentSlots(3);
      const controller = new AbortController();
      const result = complete(createRuntime(), { signal: controller.signal });
      const rejected = expect(result).rejects.toThrow(
        /cancelled|retired|current gateway instance binding/u,
      );
      await vi.waitFor(() =>
        expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent).queuedCount).toBe(1),
      );
      if (reason === "caller cancellation") {
        controller.abort(new Error("caller cancelled"));
      } else if (reason === "runtime retirement") {
        lifetime.abort(new Error("runtime retired"));
      } else {
        context = {} as GatewayRequestContext;
      }
      blockers.release();
      await Promise.all([rejected, blockers.settled()]);
      expect(isolated).not.toHaveBeenCalled();
      expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent)).toMatchObject({
        activeCount: 0,
        queuedCount: 0,
      });
    },
  );

  it.each(["caller cancellation", "timeout"])(
    "holds capacity through cleanup after %s and rejects late output",
    async (reason) => {
      const blockers = blockSubagentSlots(2);
      const started = createDeferred();
      const aborted = createDeferred();
      const cleanup = createDeferred();
      let runningSignal: AbortSignal | undefined;
      isolated.mockImplementationOnce(async (params) => {
        runningSignal = params.abortSignal;
        runningSignal?.addEventListener("abort", () => aborted.resolve(), { once: true });
        started.resolve();
        await cleanup.promise;
        return {
          text: "late output",
          provider: params.provider,
          model: params.model,
          owner: { kind: "harness", id: "test-runtime" },
        };
      });
      const controller = new AbortController();
      const runtime = createRuntime();
      const first = complete(runtime, {
        signal: controller.signal,
        ...(reason === "timeout" ? { timeoutMs: 10 } : {}),
      });
      await started.promise;
      const second = complete(runtime);
      await vi.waitFor(() =>
        expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent).queuedCount).toBe(1),
      );
      const rejected =
        reason === "timeout"
          ? expect(first).rejects.toMatchObject({ name: "TimeoutError" })
          : expect(first).rejects.toThrow("caller cancelled");
      if (reason === "caller cancellation") {
        controller.abort(new Error("caller cancelled"));
      }
      await aborted.promise;
      expect(runningSignal?.aborted).toBe(true);
      expect(isolated).toHaveBeenCalledOnce();
      expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent)).toMatchObject({
        activeCount: 3,
        queuedCount: 1,
      });
      cleanup.resolve();
      await rejected;
      await expect(second).resolves.toEqual({ text: "research:test-provider/research-model" });
      expect(isolated).toHaveBeenCalledTimes(2);
      blockers.release();
      await blockers.settled();
    },
  );

  function configureResearchFallbacks() {
    config.agents = {
      defaults: { model: "test-provider/global-model" },
      entries: {
        main: { model: "test-provider/main-model" },
        research: {
          model: {
            primary: "test-provider/research-model@research-profile",
            fallbacks: ["fallback-provider/fallback-model"],
          },
        },
      },
    };
    setRuntimeConfigSnapshot(config);
  }

  it("fails over default plugin completions to the agent's configured model.fallbacks", async () => {
    configureResearchFallbacks();
    isolated.mockRejectedValueOnce(
      new FailoverError(
        "ExpiredTokenException: The security token included in the request is expired",
        {
          reason: "auth",
          provider: "test-provider",
          model: "research-model",
        },
      ),
    );
    isolated.mockResolvedValueOnce({
      text: "fallback-ok",
      provider: "fallback-provider",
      model: "fallback-model",
      owner: { kind: "harness", id: "test-runtime" },
    });
    await expect(complete(createRuntime())).resolves.toEqual({ text: "fallback-ok" });
    expect(isolated).toHaveBeenCalledTimes(2);
    expect(isolated.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        provider: "test-provider",
        model: "research-model",
        authProfileId: "research-profile",
      }),
    );
    expect(isolated.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        provider: "fallback-provider",
        model: "fallback-model",
        authProfileId: undefined,
      }),
    );
    expect(isolated.mock.calls[0]?.[0].abortSignal).toBe(isolated.mock.calls[1]?.[0].abortSignal);
  });

  it("keeps explicit plugin completion overrides on a single candidate", async () => {
    configureResearchFallbacks();
    config.plugins = {
      entries: {
        [PLUGIN_ID]: {
          subagent: { allowModelOverride: true, allowedModels: ["test-provider/override"] },
        },
      },
    };
    isolated.mockRejectedValueOnce(
      new FailoverError(
        "ExpiredTokenException: The security token included in the request is expired",
        {
          reason: "auth",
          provider: "test-provider",
          model: "override",
        },
      ),
    );
    await expect(complete(createRuntime(), { model: "test-provider/override" })).rejects.toThrow(
      /ExpiredTokenException|failover/i,
    );
    expect(isolated).toHaveBeenCalledOnce();
    expect(isolated.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        provider: "test-provider",
        model: "override",
      }),
    );
  });

  it.each([
    {
      name: "default selection",
      model: undefined as string | undefined,
      allowOverride: false,
    },
    {
      name: "explicit override",
      model: "alias-chain/latest@work",
      allowOverride: true,
    },
  ])(
    "preserves the resolved $name and its pinned profile through chained aliases",
    async ({ model, allowOverride }) => {
      normalizeProviderModelIdWithRuntime.mockImplementation(
        ({ provider, context: modelContext }) => {
          if (provider !== "alias-chain") {
            return undefined;
          }
          if (modelContext.modelId === "latest") {
            return "release";
          }
          if (modelContext.modelId === "release") {
            return "stable";
          }
          return undefined;
        },
      );
      config.agents = {
        defaults: { model: "test-provider/global-model" },
        entries: {
          main: { model: "test-provider/main-model" },
          research: {
            model: {
              primary: "alias-chain/latest@work",
              fallbacks: ["fallback-provider/fallback-model"],
            },
          },
        },
      };
      if (allowOverride) {
        config.plugins = {
          entries: {
            [PLUGIN_ID]: { subagent: { allowModelOverride: true } },
          },
        };
      }
      setRuntimeConfigSnapshot(config);

      await expect(complete(createRuntime(), model ? { model } : {})).resolves.toEqual({
        text: "research:alias-chain/release",
      });
      expect(isolated).toHaveBeenCalledOnce();
      expect(isolated.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          provider: "alias-chain",
          model: "release",
          authProfileId: "work",
        }),
      );
    },
  );
});
