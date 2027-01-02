import assert from "node:assert/strict";
import path from "node:path";
import { AssistantMessageEventStream } from "@openclaw/llm-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createAiTransportHost, runWithAiTransportHost } from "../../../../packages/ai/src/host.js";
import {
  anthropicEvents,
  createAnthropicResponse,
} from "../../../../packages/ai/src/provider-transport-parity.test-support.js";
import { createAnthropicMessagesTransportStreamFn } from "../../../../packages/ai/src/transports/anthropic-transport-stream.js";
import { setCurrentPluginMetadataSnapshot } from "../../../plugins/current-plugin-metadata.test-support.js";
import { loadPluginManifest } from "../../../plugins/manifest.js";
import { clearPluginMetadataLifecycleCaches } from "../../../plugins/plugin-metadata-lifecycle.js";
import { createPluginMetadataSnapshotFixture } from "../../../plugins/plugin-metadata.test-support.js";
import * as providerRuntime from "../../../plugins/provider-runtime.js";
import * as providerThinking from "../../../plugins/provider-thinking.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import {
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../../plugins/runtime.js";
import { withPluginRuntimeGenerationScope } from "../../../plugins/runtime/generation-scope.js";
import type { ProviderPlugin } from "../../../plugins/types.js";
import { loadBundledPluginFacade } from "../../../test-utils/bundled-plugin-public-surface.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import { createTestAdmittedRunContext } from "../../admitted-run-context.test-support.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  type AuthProfileStore,
} from "../../auth-profiles.js";
import { pickFallbackThinkingLevel } from "../../embedded-agent-helpers/thinking.js";
import { subscribeEmbeddedAgentSession } from "../../embedded-agent-subscribe.js";
import { registerAgentHarness, getRegisteredAgentHarness } from "../../harness/registry.js";
import {
  runAgentHarnessAttempt,
  runAgentHarnessSettledTurnFinalization,
} from "../../harness/selection.js";
import { createHarnessAttemptParams } from "../../harness/selection.test-support.js";
import type { AgentHarnessV3, AgentHarnessAttemptParamsV3 } from "../../harness/types.js";
import * as modelAuth from "../../model-auth.js";
import type { ResolvedProviderAuth } from "../../model-auth.js";
import type { PreparedModelThinkingCapability } from "../../model-catalog-lookup.js";
import { prepareCandidateModelProfile } from "../../model-profile-selection.js";
import type { ProviderModelProfilePolicy } from "../../model-profile.types.js";
import type { PreparedModelRuntimeSnapshot } from "../../prepared-model-runtime.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import { DefaultResourceLoader } from "../../sessions/resource-loader.js";
import { createAgentSession } from "../../sessions/sdk.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { makeEmbeddedRunnerAttempt } from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { createEmptyPreparedModelRuntimeFixture } from "../model.fixture.test-support.js";
import {
  createModelGenerationFixture,
  publishCurrentModelGeneration,
} from "../model.generation-scope.test-support.js";
import { createEmptyAgentDiscoveryStores } from "../model.js";
import { createRunEntryCandidatePlanner } from "../run-entry-runtime.js";
import { prepareEmbeddedThinking } from "../utils.js";
import { RUNTIME_AUTH_REFRESH_MIN_DELAY_MS } from "./helpers.js";
import * as modelHarness from "./model-harness.js";
import { createModelOwnershipFixture } from "./model-setup.ownership.test-support.js";
import { prepareEmbeddedRunRuntime } from "./runtime.js";
import type { NativeAwareEmbeddedRunAttemptParams } from "./types.js";

vi.mock("../../model-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../model-auth.js")>()),
  getApiKeyForModelCore: async ({ profileId }: { profileId: string }) =>
    ({
      apiKey: "fixture-key",
      mode: profileId === "openai:subscription" ? "token" : "api-key",
      source: "fixture",
      profileId,
    }) satisfies ResolvedProviderAuth,
}));
// mock-isolation: Runtime preparation uses synthetic credentials without host auth reads.
vi.mock("openclaw/plugin-sdk/provider-auth-runtime", () => ({
  resolveApiKeyForProvider: async () => ({ mode: "token", apiKey: "fixture-token" }),
  resolveProviderAuthProfileMetadataAsync: async () => ({}),
}));
vi.mock("openclaw/plugin-sdk/provider-catalog-live-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-catalog-live-runtime")>()),
  fetchLiveProviderModelRows: async () => [
    {
      slug: "gpt-5.6-luna",
      supported_reasoning_levels: ["none", "low", "medium", "high", "xhigh", "max", "ultra"],
    },
  ],
}));
vi.mock("../../harness/runtime-plugin.js", () => ({
  ensureSelectedAgentHarnessPlugin: async () => undefined,
}));
const selectedHarness = vi.hoisted(() => ({ id: "codex" }));
vi.mock("../../harness/selection.js", async (importOriginal) => {
  const harness = {
    get id() {
      return selectedHarness.id;
    },
    label: "Codex fixture",
    get authBootstrap() {
      return selectedHarness.id === "codex" ? ("harness" as const) : undefined;
    },
    supports: () => ({ supported: true }),
    runAttempt: vi.fn(),
  };
  return {
    ...(await importOriginal<typeof import("../../harness/selection.js")>()),
    selectAgentHarnessDecision: () => ({ harness, candidates: [] }),
    selectAgentHarnessForPreparedModelProviders: () => harness,
  };
});

const MODEL_ID = "gpt-5.6-luna";
const PLATFORM = "https://api.openai.com/v1";
const SUBSCRIPTION = "https://chatgpt.com/backend-api/codex";
const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];

describe("foreground Messages explicit Off handoff", () => {
  it("hands Off to the active route and keeps the saved preference across account rotation", async () => {
    const state = await createOpenClawTestState({
      label: "messages-off-handoff",
      scenario: "minimal",
    });
    onTestFinished(async () => {
      selectedHarness.id = "codex";
      setCurrentPluginMetadataSnapshot(undefined);
      resetPluginRuntimeStateForTest();
      clearPluginMetadataLifecycleCaches();
      clearRuntimeAuthProfileStoreSnapshots();
      await state.cleanup();
    });
    selectedHarness.id = "openclaw";

    const workspaceDir = state.workspaceDir;
    const agentDir = state.agentDir();
    const provider = "messages-fixture";
    const modelId = "claude-opus-5-5";
    const routes: {
      name: string;
      mandatoryWire?: true;
      nativeCapabilityDefault?: true;
      observeReasoning?: true;
      thinkingRequired?: true;
      authoredLevels?: string[];
      hookLevels?: ("off" | "low" | "high")[];
      offMappedTo?: "off" | "high" | null;
      expected: "off" | "low";
      effort?: "low";
    }[] = [
      { name: "optional", expected: "off" },
      { name: "hook-restricted", hookLevels: ["low", "high"], expected: "low", effort: "low" },
      { name: "hook-allows-off", hookLevels: ["off", "high"], expected: "off" },
      {
        name: "provider-mandatory",
        mandatoryWire: true,
        observeReasoning: true,
        expected: "low",
        effort: "low",
      },
      {
        name: "native-capability-default",
        nativeCapabilityDefault: true,
        observeReasoning: true,
        expected: "low",
        effort: "low",
      },
      { name: "optional-after-mandatory", observeReasoning: true, expected: "off" },
      { name: "account-required", thinkingRequired: true, expected: "low", effort: "low" },
      {
        name: "authored-excludes-off",
        authoredLevels: ["low", "high"],
        expected: "low",
        effort: "low",
      },
      { name: "explicit-off-exclusion", offMappedTo: null, expected: "low", effort: "low" },
      { name: "off-maps-to-high", offMappedTo: "high", expected: "low", effort: "low" },
      { name: "off-maps-to-off", offMappedTo: "off", expected: "off" },
      { name: "empty-authored-levels", authoredLevels: [], expected: "off" },
      { name: "invalid-authored-levels", authoredLevels: ["unrecognized"], expected: "off" },
      { name: "authored-off-alias", authoredLevels: ["none", "high"], expected: "off" },
    ];
    const profiles = routes.map((route) => `${provider}:${route.name}`);
    const config = { auth: { order: { [provider]: profiles } } };
    const generation = createModelGenerationFixture({
      label: "messages-off-handoff",
      provider,
      requestProvider: provider,
      modelId,
      runtimeApi: "anthropic-messages",
      agentDir,
      workspaceDir,
      config,
    });
    const [entry] = generation.pluginRegistry.providers;
    assert(entry);
    const resolveThinkingProfile = vi.fn<NonNullable<ProviderPlugin["resolveThinkingProfile"]>>(
      ({ baseUrl }) => {
        const levels = routes.find(
          ({ name }) => baseUrl === `https://${name}.messages.example.test`,
        )?.hookLevels;
        return levels ? { levels: levels.map((id) => ({ id, label: id })) } : undefined;
      },
    );
    entry.provider.resolveThinkingProfile = resolveThinkingProfile;
    entry.provider.preferRuntimeResolvedModel = () => true;
    entry.provider.resolveDynamicModel = ({ authProfileId }) => {
      const route = routes[profiles.indexOf(authProfileId ?? "")] ?? routes[0];
      assert(route);
      return {
        ...generation.resolveDynamicModel(),
        baseUrl: `https://${route.name}.messages.example.test`,
        reasoning: route.thinkingRequired !== true,
        params: route.nativeCapabilityDefault
          ? undefined
          : {
              claudeCapabilities: {
                adaptiveThinking: true,
                disabledThinking: route.mandatoryWire !== true,
              },
            },
        thinkingLevelMap: route.offMappedTo === undefined ? undefined : { off: route.offMappedTo },
        compat: { thinkingRequired: route.thinkingRequired, thinkingLevels: route.authoredLevels },
      };
    };
    publishCurrentModelGeneration(generation);
    await state.writeAuthProfiles({
      version: 1,
      profiles: Object.fromEntries(
        profiles.map((profileId) => [profileId, { type: "api_key", provider, key: "fixture-key" }]),
      ),
    } satisfies AuthProfileStore);

    const runId = "messages-off-handoff";
    const runtime = await withPluginRuntimeGenerationScope(generation.preparedModelRuntime, () =>
      prepareEmbeddedRunRuntime({
        assertCurrent: () => {},
        runParams: {
          runId,
          admittedRunContext: createTestAdmittedRunContext(runId),
          sessionId: runId,
          sessionKey: `agent:main:${runId}`,
          agentId: "main",
          prompt: "Hi",
          workspaceDir,
          timeoutMs: 5_000,
          config,
          thinkLevel: "low",
          thinkingExplicit: true,
          requestedThinkLevel: "off",
        },
        provider,
        modelId,
        agentDir,
        workspaceDir,
        globalLane: "test",
        hookRunner: undefined,
        hookContext: { sessionId: runId, workspaceDir },
        markStartupStage: () => {},
        notifyExecutionPhase: () => {},
        fallbackConfigured: false,
        preparedModelRuntime: generation.preparedModelRuntime,
      }),
    );

    try {
      expect(runtime.profileCandidates.slice(0, profiles.length)).toEqual(profiles);
      const sessionManager = guardSessionManager(SessionManager.inMemory(workspaceDir), {
        contextWindowTokens: runtime.snapshot().effectiveModel.contextWindow,
      });
      const resourceLoader = new DefaultResourceLoader({ cwd: workspaceDir, agentDir });
      const settingsManager = SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      });
      const requests: Request[] = [];
      const host = createAiTransportHost({
        buildModelFetch: () => async (input, init) => {
          requests.push(new Request(input, init));
          return createAnthropicResponse(anthropicEvents);
        },
      });
      const transport = createAnthropicMessagesTransportStreamFn();
      const streamSimple = vi.fn((...args: Parameters<typeof transport>) => {
        const stream = runWithAiTransportHost(host, () => transport(...args));
        assert(stream instanceof AssistantMessageEventStream);
        return stream;
      });

      for (const [index, route] of routes.entries()) {
        if (index > 0) {
          expect(
            await withPluginRuntimeGenerationScope(generation.preparedModelRuntime, () =>
              runtime.advanceAttemptAuthProfile(),
            ),
          ).toBe(true);
        }
        const active = runtime.snapshot();
        const model = active.effectiveModel;
        expect(active.lastProfileId).toBe(profiles[index]);
        expect(model).toMatchObject({ id: modelId, provider, reasoning: true });
        expect(model.compat?.thinkingRequired).toBe(route.thinkingRequired);
        expect(model.params?.canonicalModelId).toBeUndefined();
        if (route.hookLevels || route.mandatoryWire) {
          expect(model.compat?.thinkingLevels).toBeUndefined();
          expect(resolveThinkingProfile).toHaveBeenCalledWith(
            expect.objectContaining({ baseUrl: `https://${route.name}.messages.example.test` }),
          );
        }
        const { agentCoreThinkingLevel, providerThinkingLevel } = prepareEmbeddedThinking(
          active.thinkLevel,
          active.projectThinkingLevel ?? model,
        );
        const modelRegistry = runtime.modelRegistry;
        modelRegistry.registerProvider(provider, { api: "anthropic-messages", streamSimple });
        const { session } = await createAgentSession({
          cwd: workspaceDir,
          model,
          thinkingLevel: agentCoreThinkingLevel,
          thinkingExplicit: true,
          tools: [],
          systemPrompt: "Test session prompt",
          modelRegistry,
          resourceLoader,
          sessionManager,
          settingsManager,
        });
        const onReasoningStream = vi.fn();
        const subscription = route.observeReasoning
          ? subscribeEmbeddedAgentSession({
              runId,
              session,
              sessionId: runId,
              reasoningMode: "stream",
              thinkingLevel: active.thinkLevel,
              onReasoningStream,
            })
          : undefined;
        try {
          await session.prompt("Hi");
          await subscription?.waitForPendingEvents();
          if (route.observeReasoning) {
            if (route.expected === "off") {
              expect.soft(onReasoningStream, route.name).not.toHaveBeenCalled();
            } else {
              expect.soft(onReasoningStream, route.name).toHaveBeenCalled();
            }
          }
          if (route.mandatoryWire || route.nativeCapabilityDefault) {
            const attemptedThinkingLevel = providerThinkingLevel ?? active.thinkLevel;
            assert(attemptedThinkingLevel);
            expect
              .soft(
                pickFallbackThinkingLevel({
                  message: "Reasoning is mandatory for this endpoint. Supported values are: low.",
                  model,
                  attempted: new Set([attemptedThinkingLevel]),
                  canRetry: active.canRetryThinkingLevel,
                  thinkingExplicit: true,
                }),
                route.name,
              )
              .toBeUndefined();
          }
          expect.soft(active.thinkLevel, route.name).toBe(route.expected);
          expect.soft(session.thinkingLevel, route.name).toBe(route.expected);
          expect(session.agent.state.messages.at(-1)).toMatchObject({
            role: "assistant",
            stopReason: "stop",
          });
          expect
            .soft(
              sessionManager
                .getEntries()
                .flatMap((transcriptEntry) =>
                  transcriptEntry.type === "thinking_level_change"
                    ? [transcriptEntry.thinkingLevel]
                    : [],
                ),
              route.name,
            )
            .toEqual(["off"]);
          expect(streamSimple).toHaveBeenCalledTimes(index + 1);
          expect(streamSimple.mock.lastCall?.[0]).toBe(model);
          expect.soft(streamSimple.mock.lastCall?.[2], route.name).toMatchObject({
            reasoning: route.expected,
            onPayload: expect.any(Function),
          });
          expect(requests).toHaveLength(index + 1);
          const request = requests.at(-1);
          assert(request);
          expect(request.method).toBe("POST");
          expect(new URL(request.url).hostname).toBe(`${route.name}.messages.example.test`);
          const payload: unknown = await request.json();
          expect(payload).toMatchObject({ model: modelId });
          if (route.effort) {
            expect.soft(payload, route.name).toMatchObject({
              thinking: { type: "adaptive", display: "summarized" },
              output_config: { effort: route.effort },
            });
          } else {
            expect.soft(payload, route.name).toMatchObject({ thinking: { type: "disabled" } });
            expect.soft(payload, route.name).not.toHaveProperty("output_config");
          }
        } finally {
          subscription?.unsubscribe();
          session.dispose();
        }
      }
    } finally {
      runtime.stopRuntimeAuthRefreshTimer();
    }
  });
});

describe("selected route thinking metadata at runtime preparation", () => {
  let state: OpenClawTestState;
  let root: string;
  let preparedModelRuntime: PreparedModelRuntimeSnapshot;
  let profilePolicy: ProviderModelProfilePolicy;

  beforeEach(async () => {
    state = await createOpenClawTestState({ label: "effort-route", scenario: "minimal" });
    root = state.workspaceDir;
    const { buildOpenAIProvider } = await loadBundledPluginFacade<{
      buildOpenAIProvider: () => ProviderPlugin;
    }>({ pluginId: "openai", artifactBasename: "api.js" });
    const provider = buildOpenAIProvider();
    profilePolicy = provider;
    const pluginDir = path.resolve("extensions/openai");
    const loaded = loadPluginManifest(pluginDir);
    if (!loaded.ok) {
      throw new Error(loaded.error);
    }
    const metadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: [{ ...loaded.manifest, origin: "bundled", rootDir: pluginDir }],
    });
    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.providers.push({ pluginId: "openai", source: pluginDir, provider });
    const config = {};
    setCurrentPluginMetadataSnapshot(metadataSnapshot, { config, workspaceDir: root });
    setActivePluginRegistry(pluginRegistry, "effort-route", "default", root);
    preparedModelRuntime = {
      ...createEmptyPreparedModelRuntimeFixture({
        agentDir: state.agentDir(),
        config,
        metadataSnapshot,
        createStores: createEmptyAgentDiscoveryStores,
      }),
      workspaceDir: root,
      pluginRegistry,
    };
    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        "openai:platform": { type: "api_key", provider: "openai", key: "fixture-key" },
        "openai:subscription": { type: "token", provider: "openai", token: "fixture-token" },
      },
    } satisfies AuthProfileStore);
  });

  afterEach(async () => {
    setCurrentPluginMetadataSnapshot(undefined);
    resetPluginRuntimeStateForTest();
    clearPluginMetadataLifecycleCaches();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    clearRuntimeAuthProfileStoreSnapshots();
    await state.cleanup();
  });

  async function prepareEmbeddedRoute(
    route: "platform" | "subscription",
    changed: boolean,
    explicit: boolean | undefined,
    plannedOn: "platform" | "subscription" | false,
    rateLimitRotation?: Parameters<typeof prepareEmbeddedRunRuntime>[0]["rateLimitRotation"],
  ) {
    selectedHarness.id = "openclaw";
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw new Error("unexpected network request");
      }),
    );
    const runId = `embedded-${route}`;
    const next = route === "platform" ? "subscription" : "platform";
    const order = [`openai:${route}`, `openai:${next}`];
    const requested = { provider: "openai", model: MODEL_ID };
    const plan = plannedOn
      ? await createRunEntryCandidatePlanner({
          cfg: {},
          requested,
          agentId: "main",
          thinking: {
            pinnedLevel: "off",
            catalog: [
              {
                provider: "openai",
                id: MODEL_ID,
                reasoning: true,
                api: plannedOn === "platform" ? "openai-responses" : "openai-chatgpt-responses",
                thinkingLevelMap: { off: plannedOn === "platform" ? "none" : null },
                compat: {
                  supportedReasoningEfforts:
                    plannedOn === "platform" ? ["none", ...EFFORTS] : EFFORTS,
                },
              },
            ],
          },
        })(requested.provider, requested.model, "openclaw")
      : undefined;
    if (plan) {
      expect(plan).toMatchObject({
        requestedThinkLevel: "off",
        thinkLevel: plannedOn === "platform" ? "off" : "low",
      });
    }
    const runtime = await withPluginRuntimeGenerationScope(preparedModelRuntime, () =>
      prepareEmbeddedRunRuntime({
        assertCurrent: () => {},
        rateLimitRotation,
        runParams: {
          runId,
          admittedRunContext: createTestAdmittedRunContext(runId),
          sessionId: "effort-session",
          sessionKey: "agent:main:effort-session",
          agentId: "main",
          prompt: "Reply briefly.",
          workspaceDir: root,
          timeoutMs: 5_000,
          config: {
            ...preparedModelRuntime.config,
            ...(plan ? { auth: { order: { openai: order } } } : {}),
            agents: {
              defaults: { models: { ["openai/" + MODEL_ID]: { params: { thinking: "high" } } } },
            },
          },
          authProfileId: `openai:${route}`,
          authProfileIdSource: plan ? "auto" : "user",
          thinkLevel: plan?.thinkLevel ?? "off",
          thinkingExplicit: explicit,
          requestedThinkLevel: plan?.requestedThinkLevel,
          modelThinkingCapability: plan?.modelThinkingCapability,
          preparedModelProfile: plan?.preparedModelProfile,
          ...(changed ? { resolvedModelSelection: { provider: "openai", modelId: MODEL_ID } } : {}),
        },
        provider: "openai",
        modelId: changed ? "gpt-4.1" : MODEL_ID,
        agentDir: preparedModelRuntime.agentDir,
        workspaceDir: root,
        globalLane: "test",
        hookRunner: undefined,
        hookContext: { sessionId: "effort-session", workspaceDir: root },
        markStartupStage: () => {},
        notifyExecutionPhase: () => {},
        fallbackConfigured: false,
        preparedModelRuntime,
      }),
    );
    return { runtime, plan, order, next };
  }

  it("uses the rotated account's implicit reasoning level after a refresh", async () => {
    const { runtime, order } = await prepareEmbeddedRoute(
      "subscription",
      false,
      false,
      "subscription",
    );
    try {
      const initial = runtime.snapshot().thinkLevel;
      expect(
        await withPluginRuntimeGenerationScope(preparedModelRuntime, () =>
          runtime.advanceAttemptAuthProfile(),
        ),
      ).toBe(true);
      const selected = runtime.snapshot();
      expect(selected.thinkLevel).not.toBe(initial);
      const { runtime: resumed } = await prepareEmbeddedRoute(
        "subscription",
        false,
        false,
        "subscription",
        {
          provider: "openai",
          modelId: MODEL_ID,
          previousProfileId: order[0],
          profileId: selected.lastProfileId,
        },
      );
      try {
        expect(resumed.snapshot()).toMatchObject({
          lastProfileId: selected.lastProfileId,
          thinkLevel: selected.thinkLevel,
        });
      } finally {
        resumed.stopRuntimeAuthRefreshTimer();
      }
    } finally {
      runtime.stopRuntimeAuthRefreshTimer();
      selectedHarness.id = "codex";
    }
  });

  it("projects ultra with the physical model when a logical alias has a different ladder", async () => {
    const resolve = modelHarness.resolveEmbeddedRunEffectiveModel;
    using deployment = vi.spyOn(modelHarness, "resolveEmbeddedRunEffectiveModel");
    deployment.mockImplementation((input) => {
      const resolved = resolve(input);
      return {
        ...resolved,
        effectiveModel: { ...resolved.effectiveModel, id: "wire-deployment" },
      };
    });
    using policy = vi.spyOn(providerThinking, "resolveEffectiveThinkingProfile");
    policy.mockImplementation(({ context }) => ({
      levels: [{ id: "low" }, { id: context.modelId === MODEL_ID ? "xhigh" : "high" }],
      defaultLevel: "low",
    }));
    const { runtime } = await prepareEmbeddedRoute("platform", false, true, false);
    try {
      const active = runtime.snapshot();
      expect(active.effectiveModel.id).toBe("wire-deployment");
      expect(active.canRetryThinkingLevel("xhigh")).toBe(true);
      const effort = prepareEmbeddedThinking(
        "ultra",
        active.projectThinkingLevel ?? active.effectiveModel,
      );
      expect(effort.providerThinkingLevel).toBe("high");
    } finally {
      runtime.stopRuntimeAuthRefreshTimer();
      selectedHarness.id = "codex";
    }
  });

  it("keeps the admitted implicit level on a header-only renewal", async () => {
    using exchange = vi
      .spyOn(providerRuntime, "prepareProviderRuntimeAuth")
      .mockResolvedValueOnce({ apiKey: "fixture-first", baseUrl: PLATFORM })
      .mockResolvedValueOnce({
        apiKey: "fixture-second",
        baseUrl: PLATFORM,
        request: { headers: { "X-Route": "renewed" } },
      });
    const { runtime } = await prepareEmbeddedRoute("platform", false, false, false);
    try {
      const first = runtime.snapshot();
      expect(first.thinkLevel).toBe("off");
      expect(await runtime.maybeRefreshRuntimeAuthForAuthError("401 invalid API key", false)).toBe(
        true,
      );
      const next = runtime.snapshot();
      expect(exchange).toHaveBeenCalledTimes(2);
      expect(next.effectiveModel).not.toBe(first.effectiveModel);
      expect(next.effectiveModel.baseUrl).toBe(first.effectiveModel.baseUrl);
      expect(next.attemptedThinking).toBe(first.attemptedThinking);
      expect(next.thinkLevel).toBe("off");
    } finally {
      runtime.stopRuntimeAuthRefreshTimer();
      selectedHarness.id = "codex";
    }
  });

  it.each(["scheduled", "auth error"] as const)(
    "updates effort after %s moves the endpoint",
    async (reason) => {
      const scheduled = reason === "scheduled";
      using exchange = vi
        .spyOn(providerRuntime, "prepareProviderRuntimeAuth")
        .mockResolvedValueOnce({
          apiKey: "synthetic-first",
          baseUrl: SUBSCRIPTION,
          ...(scheduled ? { expiresAt: Date.now() + 30_000 } : {}),
        })
        .mockResolvedValueOnce({ apiKey: "synthetic-second", baseUrl: PLATFORM });
      using policy = vi.spyOn(providerThinking, "resolveEffectiveThinkingProfile").mockReturnValue({
        levels: [{ id: "low" }, { id: "high" }, { id: "xhigh" }],
        defaultLevel: "low",
      });
      if (scheduled) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      }
      try {
        const { runtime } = await prepareEmbeddedRoute("subscription", false, true, false);
        try {
          const first = runtime.snapshot();
          expect(first.effectiveModel.baseUrl).toBe(SUBSCRIPTION);
          expect(first.thinkLevel).toBe("low");
          first.attemptedThinking.add("low");
          runtime.setThinkLevel("high", first);
          expect(runtime.snapshot().thinkLevel).toBe("high");
          policy.mockClear().mockReturnValue({
            levels: [{ id: "medium" }, { id: "xhigh" }],
            defaultLevel: "medium",
          });
          if (scheduled) {
            await vi.advanceTimersByTimeAsync(RUNTIME_AUTH_REFRESH_MIN_DELAY_MS);
          } else {
            expect(
              await runtime.maybeRefreshRuntimeAuthForAuthError("401 invalid API key", false),
            ).toBe(true);
          }
          expect(exchange).toHaveBeenCalledTimes(2);
          const next = runtime.snapshot();
          expect(next.effectiveModel.baseUrl).toBe(PLATFORM);
          expect(next.thinkLevel).toBe("medium");
          expect(next.attemptedThinking).not.toContain("low");
          expect(next.canRetryThinkingLevel("high")).toBe(false);
          expect(first.canRetryThinkingLevel("high")).toBe(true);
          // Failure classification can inspect the refreshed owner before it
          // commits a suggestion chosen against the previous attempt.
          expect(first.canRetryThinkingLevel("xhigh")).toBe(true);
          expect(next.canRetryThinkingLevel("xhigh")).toBe(true);
          runtime.setThinkLevel("xhigh", first);
          expect(runtime.snapshot().thinkLevel).toBe("medium");
          expect(first.attemptedThinking).toContain("low");
          runtime.setThinkLevel("high", first);
          expect(runtime.snapshot().thinkLevel).toBe("medium");
          expect(policy).toHaveBeenCalledOnce();
        } finally {
          runtime.stopRuntimeAuthRefreshTimer();
        }
      } finally {
        selectedHarness.id = "codex";
        if (scheduled) {
          vi.useRealTimers();
        }
      }
    },
  );

  it.each([
    [undefined, true, "medium"],
    ["high", true, "high"],
    ["xhigh", true, "medium"],
    ["xhigh", false, "xhigh"],
  ] as const)(
    "rechecks retry %s when the account refreshes its model (success %s)",
    async (retry, success, expected) => {
      const profileId = "openai:subscription";
      const access = "synthetic-credential";
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          [profileId]: {
            type: "oauth",
            provider: "openai",
            access,
            refresh: "synthetic-refresh-grant",
            expires: Date.now() + 120_000,
          },
        },
      } satisfies AuthProfileStore);
      using credentials = vi.spyOn(modelAuth, "getApiKeyForModelCore").mockResolvedValue({
        apiKey: access,
        mode: "oauth",
        profileId,
        source: "profile",
      });
      using policy = vi.spyOn(providerThinking, "resolveEffectiveThinkingProfile").mockReturnValue({
        levels: [{ id: "low" }, { id: "high" }, { id: "xhigh" }],
        defaultLevel: "low",
      });
      const { runtime } = await prepareEmbeddedRoute("subscription", false, true, false);
      try {
        const first = runtime.snapshot();
        expect(first.lastProfileId).toBe(profileId);
        expect(first.apiKeyInfo?.mode).toBe("oauth");
        expect(runtime.profileCandidates).toContain(profileId);
        expect(first.thinkLevel).toBe("low");
        expect(first.canRetryThinkingLevel("low")).toBe(true);
        first.attemptedThinking.add("low");
        if (retry) {
          expect(first.canRetryThinkingLevel(retry)).toBe(true);
        }
        runtime.setThinkLevel(retry, first);
        if (!success) {
          credentials.mockRejectedValueOnce(new Error("synthetic refresh failure"));
        }
        policy.mockClear().mockReturnValue({
          levels: [{ id: "medium" }, { id: "high" }],
          defaultLevel: "medium",
        });
        const refreshed = await withPluginRuntimeGenerationScope(preparedModelRuntime, () =>
          runtime.maybeRefreshRuntimeAuthForAuthError(
            '401 {"error":{"code":"token_expired","message":"Provided authentication token is expired."}}',
            false,
          ),
        );
        expect(credentials).toHaveBeenLastCalledWith(
          expect.objectContaining({ profileId, forceRefresh: true }),
        );
        expect(refreshed).toBe(success);
        const next = runtime.snapshot();
        expect(next.lastProfileId).toBe(first.lastProfileId);
        expect(next.canRetryThinkingLevel("low")).toBe(!success);
        expect(next.projectThinkingLevel?.("ultra")).toBe(success ? "high" : "xhigh");
        expect(first.projectThinkingLevel?.("ultra")).toBe("xhigh");
        expect(next.thinkLevel).toBe(expected);
        expect(next.attemptedThinking).toContain("low");
        expect(first.canRetryThinkingLevel("low")).toBe(true);
        expect(policy).toHaveBeenCalledTimes(success ? 1 : 0);
      } finally {
        runtime.stopRuntimeAuthRefreshTimer();
        selectedHarness.id = "codex";
      }
    },
  );

  it.each([
    ["platform", "off", false, undefined, false],
    ["subscription", "low", false, undefined, false],
    ["platform", "high", true, false, false],
    ["platform", "off", true, true, false],
    ["platform", "off", true, undefined, false],
    ["platform", "off", false, false, false],
    ["platform", "off", false, true, "platform"],
    ["subscription", "low", false, true, "subscription"],
    ["platform", "off", false, true, "subscription"],
    ["subscription", "low", false, true, "platform"],
  ] as const)(
    "sends embedded %s the %s level (route change %s, explicit %s, planned on %s)",
    async (route, expected, changed, explicit, plannedOn) => {
      const { runtime, plan, order, next } = await prepareEmbeddedRoute(
        route,
        changed,
        explicit,
        plannedOn,
      );
      try {
        const snapshot = runtime.snapshot();
        expect(snapshot.lastProfileId).toBe(order[0]);
        expect(snapshot.effectiveModel.baseUrl).toBe(
          route === "platform" ? PLATFORM : SUBSCRIPTION,
        );
        expect(snapshot.thinkLevel).toBe(expected);
        expect(snapshot.canRetryThinkingLevel("off")).toBe(route === "platform");
        expect(snapshot.canRetryThinkingLevel("low")).toBe(true);
        if (plan) {
          expect(runtime.profileCandidates.slice(0, 2)).toEqual(order);
          snapshot.attemptedThinking.add(expected);
          runtime.setThinkLevel("medium", snapshot);
          const advanced = await withPluginRuntimeGenerationScope(preparedModelRuntime, () =>
            runtime.advanceAttemptAuthProfile(),
          );
          expect(advanced).toBe(true);
          const second = runtime.snapshot();
          expect(second.attemptedThinking.size).toBe(0);
          expect(second.lastProfileId).toBe(order[1]);
          expect(second.effectiveModel.baseUrl).toBe(next === "platform" ? PLATFORM : SUBSCRIPTION);
          expect(second.canRetryThinkingLevel("off")).toBe(next === "platform");
          expect(second.thinkLevel).toBe(next === "platform" ? "off" : "low");
          expect(snapshot.canRetryThinkingLevel("off")).toBe(route === "platform");
          expect(snapshot.thinkLevel).toBe(expected);
          expect(await runtime.advanceAttemptAuthProfile()).toBe(false);
          expect(runtime.snapshot().thinkLevel).toBe(second.thinkLevel);
          expect(runtime.snapshot().canRetryThinkingLevel("off")).toBe(next === "platform");
        }
      } finally {
        runtime.stopRuntimeAuthRefreshTimer();
        selectedHarness.id = "codex";
      }
    },
  );

  it.each([
    ["platform", "absent", "same"],
    ["platform", "subscription", "replacement"],
    ["subscription", "absent", "same"],
    ["subscription", "platform", "same"],
  ] as const)(
    "preserves %s disablement with %s capability and %s profile",
    async (route, capability, profileSelection) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() => {
          throw new Error("unexpected network request");
        }),
      );
      const modelThinkingCapability =
        capability === "absent"
          ? undefined
          : ({
              provider: "openai",
              modelId: MODEL_ID,
              agentRuntime: "codex",
              compat: {
                supportedReasoningEfforts:
                  capability === "platform" ? ["none", ...EFFORTS] : EFFORTS,
              },
            } satisfies PreparedModelThinkingCapability);
      const runId = `effort-${route}-${capability}`;
      const preparedModelProfile = prepareCandidateModelProfile({
        provider: "openai",
        modelId: profileSelection === "same" ? MODEL_ID : "gpt-5.4",
        wireModelId: profileSelection === "same" ? MODEL_ID : "gpt-5.4",
        runtime: "codex",
        policy: profilePolicy,
      });
      const runtime = await withPluginRuntimeGenerationScope(preparedModelRuntime, () =>
        prepareEmbeddedRunRuntime({
          assertCurrent: () => {},
          runParams: {
            runId,
            admittedRunContext: createTestAdmittedRunContext(runId),
            sessionId: "effort-session",
            sessionKey: "agent:main:effort-session",
            agentId: "main",
            prompt: "Reply briefly.",
            workspaceDir: root,
            timeoutMs: 5_000,
            config: preparedModelRuntime.config,
            authProfileId: `openai:${route}`,
            authProfileIdSource: "user",
            thinkLevel: "off",
            modelThinkingCapability,
            preparedModelProfile,
          },
          provider: "openai",
          modelId: MODEL_ID,
          agentDir: preparedModelRuntime.agentDir,
          workspaceDir: root,
          globalLane: "test",
          hookRunner: undefined,
          hookContext: { sessionId: "effort-session", workspaceDir: root },
          markStartupStage: () => {},
          notifyExecutionPhase: () => {},
          fallbackConfigured: false,
          preparedModelRuntime,
        }),
      );
      try {
        const {
          effectiveModel,
          activePreparedAuthPlan,
          preparedModelProfile: currentProfile,
        } = runtime.snapshot();
        assert(currentProfile);
        if (profileSelection === "same") {
          expect(currentProfile).toBe(preparedModelProfile);
        } else {
          expect(currentProfile).not.toBe(preparedModelProfile);
          expect(currentProfile.modelProfile.resolved.context.canonicalModelId).toBe(MODEL_ID);
        }
        const platform = route === "platform";
        expect(activePreparedAuthPlan.modelRoute?.authRequirement).toBe(
          platform ? "api-key" : "subscription",
        );
        expect(effectiveModel).toMatchObject({
          baseUrl: platform ? PLATFORM : SUBSCRIPTION,
          thinkingLevelMap: { off: platform ? "none" : null },
        });
        const efforts = effectiveModel.compat?.supportedReasoningEfforts ?? [];
        if (modelThinkingCapability) {
          expect(efforts).toEqual(expect.arrayContaining(EFFORTS));
        }
        if (platform) {
          expect(efforts).toContain("none");
        } else {
          expect(efforts).not.toContain("none");
        }
      } finally {
        runtime.stopRuntimeAuthRefreshTimer();
      }
    },
  );
});

describe("native V3 thinking ownership", () => {
  it.each([
    { requested: undefined, explicit: undefined, expected: undefined },
    { requested: "high", explicit: false, expected: undefined },
    { requested: "off", explicit: true, expected: "off" },
    { requested: "ultra", explicit: undefined, expected: "ultra" },
  ] as const)(
    "captures $requested/$explicit as $expected through retry and finalization",
    async ({ requested, explicit, expected }) => {
      const fixture = await createModelOwnershipFixture({}, () => ({
        model: "native",
        auth: "native",
      }));
      const received: AgentHarnessAttemptParamsV3[] = [];
      const classify = vi.fn<NonNullable<AgentHarnessV3["classify"]>>((_result, input) => {
        expect(input).toBe(received.at(-1));
        return "ok";
      });
      const finalize = vi.fn<NonNullable<AgentHarnessV3["finalizeSettledTurn"]>>(
        async ({ attempt }) => {
          expect(attempt.thinkLevel).toBe(expected);
          expect(attempt).not.toHaveProperty("hostCapabilities");
          expect(attempt).not.toHaveProperty("onSettledTurn");
          return {
            assistant: makeAgentAssistantMessage({
              content: [{ type: "text", text: "final answer" }],
            }),
          };
        },
      );
      const harness: AgentHarnessV3 = {
        id: fixture.harness.id,
        label: fixture.harness.label,
        attemptContractVersion: 3,
        authBootstrap: "harness",
        supports: fixture.harness.supports.bind(fixture.harness),
        resolveSessionRuntimeOwnership: fixture.harness.resolveSessionRuntimeOwnership?.bind(
          fixture.harness,
        ),
        runAttempt: async (attempt) => {
          attempt.hostCapabilities.assertActive();
          expect(attempt.thinkLevel).toBe(expected);
          received.push(attempt);
          return makeEmbeddedRunnerAttempt({ sessionIdUsed: fixture.runParams.sessionId });
        },
        classify,
        finalizeSettledTurn: finalize,
      };
      registerAgentHarness(harness, { ownerPluginId: "codex" });
      const registered = getRegisteredAgentHarness(harness.id);
      if (!registered) {
        throw new Error("Expected the registered native harness");
      }
      await fixture.withRuntime(
        {
          ...(requested === undefined ? {} : { thinkLevel: requested }),
          thinkingExplicit: explicit,
        },
        async (runtime) => {
          const initial = runtime.snapshot();
          expect(initial.agentHarness).toBe(registered.harness);
          expect(initial.thinking).toEqual({
            kind: "native",
            ...(expected === undefined ? {} : { requestedLevel: expected }),
          });
          expect(initial.thinkLevel).toBe(expected);
          const { thinkLevel: _legacyLevel, ...base } = createHarnessAttemptParams(
            runtime.admittedRunContext,
            fixture.generation.preparedModelRuntime.config,
          );
          const attempt: NativeAwareEmbeddedRunAttemptParams = {
            ...base,
            provider: runtime.provider,
            modelId: runtime.modelId,
            sessionId: fixture.runParams.sessionId,
            sessionKey: fixture.runParams.sessionKey,
            model: initial.effectiveModel,
            workspaceDir: fixture.state.workspaceDir,
            expectedSessionRuntimeOwnership: { model: "native", auth: "native" },
            ...(initial.thinkLevel === undefined ? {} : { thinkLevel: initial.thinkLevel }),
          };
          await runAgentHarnessAttempt(attempt, runtime.nativeSessionRuntime);
          runtime.setThinkLevel("medium", initial);
          expect(runtime.snapshot().thinking).toEqual(initial.thinking);
          const settled = await runAgentHarnessAttempt(attempt, runtime.nativeSessionRuntime);
          expect(received).toHaveLength(2);
          expect(classify).toHaveBeenCalledTimes(2);
          const latest = received.at(-1);
          if (!latest) {
            throw new Error("Expected a capability-bearing dispatched attempt");
          }
          expect(() => latest.hostCapabilities.assertActive()).toThrow();
          const capabilityBearingFinalization = {
            ...attempt,
            hostCapabilities: latest.hostCapabilities,
          };
          await expect(
            runAgentHarnessSettledTurnFinalization(
              capabilityBearingFinalization,
              settled,
              registered.harness,
            ),
          ).resolves.toMatchObject({ outcome: "answered" });
          expect(finalize).toHaveBeenCalledOnce();
          expect(capabilityBearingFinalization.hostCapabilities).toBe(latest.hostCapabilities);
        },
      );
    },
  );

  it("retains the required concrete default for a legacy native harness", async () => {
    const fixture = await createModelOwnershipFixture({}, () => ({
      model: "native",
      auth: "native",
    }));
    await fixture.withRuntime({}, (runtime) => {
      expect(runtime.snapshot().thinking.kind).toBe("resolved");
      expect(runtime.snapshot().thinkLevel).toBeDefined();
    });
  });
});
