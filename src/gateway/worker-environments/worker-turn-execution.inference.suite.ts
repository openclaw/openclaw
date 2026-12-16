import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  WORKER_LOCAL_INFERENCE_PROTOCOL_FEATURE,
  WORKER_TOOL_ATTEMPTS_PROTOCOL_FEATURE,
} from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import { WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE } from "../../../packages/gateway-protocol/src/schema/worker-tool-admission.js";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import { modelDefinition } from "../../agents/model-auth.fixtures.test-support.js";
import { acquireAgentRunPreparedModelRuntime } from "../../agents/prepared-model-runtime.js";
import { collectToolAuditEvents } from "../../agents/tool-attempt-events.test-support.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { addTestHook } from "../../plugins/hooks.test-fixtures.js";
import {
  parseWorkerLaunchDescriptor,
  type WorkerLaunchPlan,
} from "../../worker/launch-descriptor.js";
import { roundTripWorkerLaunchDescriptor } from "../../worker/launch-descriptor.test-support.js";
import { StaleWorkerBuildError } from "./admission.js";
import { getWorkerTurnModelObserver } from "./placement-turn-claim-events.js";
import { WorkerRunnerCapacityError, type WorkerTunnelHandle } from "./tunnel-contract.js";
import {
  SESSION_ID,
  SESSION_KEY,
  attachedEnvironment,
  createWorkerSessionTurnPlacementProvider,
  createWorkerTurnTunnel,
  credential,
  placements,
  reconcileUnchangedLocalWorkspace,
  seedActivePlacement,
  sessionTarget,
  turn,
  unusedEnvironments,
} from "./worker-turn-launcher.test-support.js";

export function registerWorkerTurnInferenceTests(): void {
  it.each([
    { thinkLevel: "ultra", guidance: "Ultra active for this turn", other: "## Hyper Thinking" },
    { thinkLevel: "hyper", guidance: "## Hyper Thinking", other: "Ultra active" },
  ] as const)(
    "honors nonreasoning worker $thinkLevel effort in merge mode with scheduled tools",
    async ({ thinkLevel, guidance, other }) => {
      await seedActivePlacement();
      using audit = collectToolAuditEvents();
      const environment = attachedEnvironment();
      environment.bootstrapReceipt!.protocolFeatures.push(WORKER_TOOL_ATTEMPTS_PROTOCOL_FEATURE);
      let descriptor: WorkerLaunchPlan | undefined;
      const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>(async ({ plan }) => {
        descriptor = roundTripWorkerLaunchDescriptor({
          ...plan,
          connectionEndpoint: { kind: "unix", socketPath: "/tmp/worker-approval.sock" },
        });
        throw new WorkerRunnerCapacityError();
      });
      const tunnel = createWorkerTurnTunnel({
        launchTurn,
        runWorkspaceCommand: vi.fn(),
        syncWorkspace: vi.fn(),
        reconcileWorkspace: vi.fn(reconcileUnchangedLocalWorkspace),
        stop: vi.fn(async () => {}),
      });
      const provider = createWorkerSessionTurnPlacementProvider({
        placements,
        environments: {
          ...unusedEnvironments(),
          get: () => environment,
          acquireTurnCredential: async () => credential(),
          startTunnel: async () => tunnel,
        },
      });
      const runLocal = vi.fn();
      await expect(
        provider.executeTurn(
          { ...sessionTarget, runId: "run-scheduled" },
          {
            ...turn("run-scheduled"),
            thinkLevel,
            provider: "custom",
            model: "plain",
            config: {
              models: {
                mode: "merge",
                providers: {
                  custom: {
                    baseUrl: "https://example.invalid/v1",
                    api: "openai-completions",
                    apiKey: "synthetic-worker-api-key",
                    models: [modelDefinition("plain", { reasoning: false })],
                  },
                },
              },
            },
            permissionMode: "full",
            execSession: { permissionMode: "full" },
            execOverrides: { host: "gateway", security: "full", ask: "off" },
            toolsAllow: ["exec", "process"],
            scheduledToolPolicy: {
              version: 1,
              mode: "trusted",
              execTarget: { host: "gateway", ask: "always" },
            },
          },
          runLocal,
        ),
      ).rejects.toBeInstanceOf(WorkerRunnerCapacityError);
      expect(descriptor?.assignment.inferenceOptions.reasoning).toBe("off");
      expect(descriptor?.assignment.systemPrompt).toContain(guidance);
      expect(descriptor?.assignment.systemPrompt).not.toContain(other);
      expect(descriptor?.assignment.systemPrompt).not.toContain("Use `sessions_spawn`");
      // Paired node hosts parse the launch assignment before starting the downloaded worker.
      expect(descriptor?.assignment).not.toHaveProperty("observeToolAttempts");
      expect(audit.events).toHaveLength(0);
      expect(runLocal).not.toHaveBeenCalled();
      expect(descriptor?.assignment.toolAuthority).toMatchObject({
        allowedToolNames: ["exec", "process"],
        exec: { host: "gateway", security: "full", ask: "always" },
      });
    },
  );

  it.each([
    ...[undefined, "worker"].map((inference) => ({
      providerId: "device",
      inference,
      observe: true,
      supported: true,
    })),
    ...["worker"].map((inference) => ({
      providerId: "custom-provider",
      inference,
      observe: true,
      supported: true,
    })),
    { providerId: "device", inference: "worker", observe: false, supported: true },
    { providerId: "device", inference: "worker", observe: true, supported: false },
  ])(
    "dispatches a registered worker turn with provider-owned inference %j",
    async ({ providerId, inference, observe, supported }) => {
      await seedActivePlacement();
      const environment = attachedEnvironment();
      environment.providerId = providerId;
      environment.nodeDeviceId = "paired-inference-node";
      environment.sshEndpoint = null;
      environment.profileSnapshot = { settings: inference === undefined ? {} : { inference } };
      environment.bootstrapReceipt!.protocolFeatures.push(WORKER_LOCAL_INFERENCE_PROTOCOL_FEATURE);
      if (supported) {
        environment.bootstrapReceipt!.protocolFeatures.push("worker-model-observation-v1");
      }
      if (observe) {
        const events = channel("openclaw.worker.model");
        const subscriber = () => {};
        events.subscribe(subscriber);
        onTestFinished(() => {
          events.unsubscribe(subscriber);
        });
      }
      let descriptor: WorkerLaunchPlan | undefined;
      let hasModelObserver = false;
      const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>(
        async ({ plan, turnClaim }) => {
          hasModelObserver = Boolean(
            getWorkerTurnModelObserver({
              ...plan.admission,
              runId: plan.assignment.runId,
              turnClaim,
            }),
          );
          descriptor = roundTripWorkerLaunchDescriptor(
            parseWorkerLaunchDescriptor({
              ...plan,
              connectionEndpoint: {
                kind: "unix",
                socketPath: "/tmp/worker-local-inference.sock",
              },
            }),
          );
          throw new WorkerRunnerCapacityError();
        },
      );
      const tunnel = createWorkerTurnTunnel({
        launchTurn,
        runWorkspaceCommand: vi.fn(),
        syncWorkspace: vi.fn(),
        reconcileWorkspace: vi.fn(reconcileUnchangedLocalWorkspace),
        stop: vi.fn(async () => {}),
      });
      const environments = {
        ...unusedEnvironments(),
        get: vi.fn(() => environment),
        acquireTurnCredential: vi.fn(async () => credential()),
        startTunnel: vi.fn(async () => tunnel),
      };
      const provider = createWorkerSessionTurnPlacementProvider({ environments, placements });
      const runLocal = vi.fn();
      const params = turn("inference-placement-run");
      const baseUrl = "https://gateway-inference.example.test/v1";
      const apiKey = ["synthetic", "gateway", "inference", "fixture"].join("-");
      const workerLocal = providerId === "device" && inference === "worker";
      await expect(
        provider.executeTurn(
          {
            sessionId: SESSION_ID,
            sessionKey: SESSION_KEY,
            agentId: "main",
            runId: params.runId,
          },
          {
            ...params,
            config: {
              ...params.config,
              models: {
                providers: {
                  openai: {
                    baseUrl,
                    ...(!workerLocal ? { apiKey } : {}),
                    api: "openai-completions",
                    models: [
                      modelDefinition(params.model, {
                        reasoning: false,
                        contextWindow: 8192,
                        maxTokens: 2048,
                      }),
                    ],
                  },
                },
              },
            },
          },
          runLocal,
        ),
      ).rejects.toBeInstanceOf(WorkerRunnerCapacityError);

      expect(launchTurn).toHaveBeenCalledOnce();
      expect(environments.acquireTurnCredential).toHaveBeenCalledOnce();
      expect(environments.startTunnel).toHaveBeenCalledOnce();
      expect(runLocal).not.toHaveBeenCalled();
      expect(descriptor?.assignment.modelRef).toEqual({
        provider: params.provider,
        model: params.model,
      });
      if (workerLocal) {
        expect(descriptor?.assignment.inference).toBe("runtime-local");
      } else {
        expect(descriptor?.assignment).not.toHaveProperty("inference");
      }
      expect(hasModelObserver).toBe(workerLocal && observe && supported);
      expect(descriptor?.assignment).not.toHaveProperty("reportModelCalls");
      expect(descriptor?.assignment).not.toHaveProperty("baseUrl");
      expect(descriptor?.assignment).not.toHaveProperty("apiKey");
      expect(JSON.stringify(descriptor)).not.toContain(baseUrl);
      expect(JSON.stringify(descriptor)).not.toContain(apiKey);
      expect(placements.get(SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });
    },
  );

  it.each(["missing-feature", "missing-node", "model-policy"] as const)(
    "rejects worker inference %s before credential, tunnel, or dispatch without local fallback",
    async (rejection) => {
      await seedActivePlacement();
      const environment = attachedEnvironment();
      environment.providerId = "device";
      environment.nodeDeviceId = rejection === "missing-node" ? null : "paired-inference-node";
      environment.sshEndpoint = null;
      environment.profileSnapshot = { settings: { inference: "worker" } };
      if (rejection !== "missing-feature") {
        environment.bootstrapReceipt!.protocolFeatures.push(
          WORKER_LOCAL_INFERENCE_PROTOCOL_FEATURE,
        );
      }
      const environments = {
        ...unusedEnvironments(),
        get: vi.fn(() => environment),
      };
      const provider = createWorkerSessionTurnPlacementProvider({ environments, placements });
      const runLocal = vi.fn();
      const onExecutionPhase = vi.fn();
      const params = turn("run-rejected-local-inference");
      await expect(
        provider.executeTurn(
          {
            sessionId: SESSION_ID,
            sessionKey: SESSION_KEY,
            agentId: "main",
            runId: params.runId,
          },
          {
            ...params,
            ...(rejection === "model-policy"
              ? {
                  config: {
                    ...params.config,
                    agents: {
                      defaults: {
                        ...params.config.agents.defaults,
                        modelPolicy: { allow: ["openai/gpt-approved-only"] },
                      },
                    },
                  },
                }
              : {}),
            onExecutionPhase,
          },
          runLocal,
        ),
      ).rejects.toThrow(
        rejection === "model-policy"
          ? "Allow that model in the agent model policy"
          : rejection === "missing-node"
            ? "settings.device to a connected node"
            : "Update and restart its OpenClaw node host",
      );
      expect(environments.acquireTurnCredential).not.toHaveBeenCalled();
      expect(environments.startTunnel).not.toHaveBeenCalled();
      expect(onExecutionPhase).not.toHaveBeenCalled();
      expect(runLocal).not.toHaveBeenCalled();
      expect(placements.get(SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });
    },
  );

  it.each([
    { matcher: undefined, expectStale: true },
    { matcher: "exec", expectStale: true },
    { matcher: "sessions_spawn", expectStale: false },
  ])(
    "fails closed with StaleWorkerBuildError only when a before_tool_call hook matches worker placement tools (%j)",
    async ({ matcher, expectStale }) => {
      await seedActivePlacement();
      const input = turn(`run-stale-${matcher ?? "all"}`);
      await using runtime = await acquireAgentRunPreparedModelRuntime({
        config: input.config,
        agentId: input.agentId,
        agentDir: resolveAgentDir(input.config, input.agentId),
        workspaceDir: input.workspaceDir,
        runtimePluginSelections: [{ provider: input.provider, modelId: input.model }],
      });
      const registry = runtime.snapshot.pluginRegistry;
      assert(registry);
      const initialHookCount = registry.typedHooks.length;
      addTestHook({
        registry,
        pluginId: "worker-stale-check",
        hookName: "before_tool_call",
        ...(matcher ? { matcher: [matcher] } : {}),
        handler: () => undefined,
      });
      const narrowPrompt = vi.fn(async () => ({ toolsAllow: ["sessions_spawn"] }));
      addTestHook({
        registry,
        pluginId: "worker-stale-check",
        hookName: "before_prompt_build",
        handler: narrowPrompt,
      });
      initializeGlobalHookRunner(registry);
      const environment = attachedEnvironment();
      environment.bootstrapReceipt!.protocolFeatures =
        environment.bootstrapReceipt!.protocolFeatures.filter(
          (feature) => feature !== WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE,
        );
      const launchTurn = vi.fn(async () => {
        throw new WorkerRunnerCapacityError();
      });
      const reconcileActivePlacement = vi.fn(async () => {});
      const provider = createWorkerSessionTurnPlacementProvider({
        placements,
        reconcileActivePlacement,
        environments: {
          ...unusedEnvironments(),
          get: () => environment,
          acquireTurnCredential: async () => credential(),
          startTunnel: async () =>
            createWorkerTurnTunnel({
              launchTurn,
              reconcileWorkspace: vi.fn(reconcileUnchangedLocalWorkspace),
            }),
        },
      });
      try {
        await expect(
          provider.executeTurn(
            { ...sessionTarget, runId: input.runId },
            {
              ...input,
              pluginGeneration: runtime.pluginGeneration,
              toolsAllow: ["exec", "sessions_spawn"],
            },
            vi.fn(),
          ),
        ).rejects.toBeInstanceOf(expectStale ? StaleWorkerBuildError : WorkerRunnerCapacityError);
        expect(narrowPrompt).toHaveBeenCalledTimes(expectStale ? 0 : 1);
        expect(reconcileActivePlacement).toHaveBeenCalledTimes(expectStale ? 1 : 0);
        expect(launchTurn).toHaveBeenCalledTimes(expectStale ? 0 : 1);
      } finally {
        registry.typedHooks.length = initialHookCount;
        resetGlobalHookRunner();
        input.preparedRunAdmission.close();
      }
    },
  );
}
