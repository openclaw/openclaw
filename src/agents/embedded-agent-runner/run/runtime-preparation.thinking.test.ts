import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCurrentPluginMetadataSnapshot } from "../../../plugins/current-plugin-metadata.test-support.js";
import { loadPluginManifest } from "../../../plugins/manifest.js";
import { clearPluginMetadataLifecycleCaches } from "../../../plugins/plugin-metadata-lifecycle.js";
import { createPluginMetadataSnapshotFixture } from "../../../plugins/plugin-metadata.test-support.js";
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
import { setRuntimeAuthProfileStoreSnapshot } from "../../auth-profiles/runtime-snapshots.js";
import { registerAgentHarness, getRegisteredAgentHarness } from "../../harness/registry.js";
import {
  runAgentHarnessAttempt,
  runAgentHarnessSettledTurnFinalization,
} from "../../harness/selection.js";
import { createHarnessAttemptParams } from "../../harness/selection.test-support.js";
import type { AgentHarnessV3, AgentHarnessAttemptParamsV3 } from "../../harness/types.js";
import type { ResolvedProviderAuth } from "../../model-auth.js";
import type { PreparedModelThinkingCapability } from "../../model-catalog-lookup.js";
import { prepareCandidateModelProfile } from "../../model-profile-selection.js";
import type { ProviderModelProfilePolicy } from "../../model-profile.types.js";
import type { PreparedModelRuntimeSnapshot } from "../../prepared-model-runtime.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { makeEmbeddedRunnerAttempt } from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { createEmptyPreparedModelRuntimeFixture } from "../model.fixture.test-support.js";
import { createEmptyAgentDiscoveryStores } from "../model.js";
import { createModelOwnershipFixture } from "./model-setup.ownership.test-support.js";
import { prepareEmbeddedRunRuntime } from "./runtime.js";
import type { NativeAwareEmbeddedRunAttemptParams } from "./types.js";

// Keep route planning/auth commit real; isolate credential acquisition and native installation.
vi.mock("../../model-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../model-auth.js")>()),
  getApiKeyForModelCore: async ({ profileId }: { profileId: string }) =>
    ({
      apiKey: "fixture-key",
      mode: "api-key",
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
    authBootstrap: "harness",
    supports: () => ({ supported: true }),
    runAttempt: vi.fn(),
  };
  return {
    ...(await importOriginal<typeof import("../../harness/selection.js")>()),
    selectAgentHarness: () => harness,
    selectAgentHarnessForPreparedModelProviders: () => harness,
  };
});

const MODEL_ID = "gpt-5.6-luna";
const PLATFORM = "https://api.openai.com/v1";
const SUBSCRIPTION = "https://chatgpt.com/backend-api/codex";
const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];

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

  const blockedUntil = Date.now() + 5 * 24 * 60 * 60_000;
  it.each([
    {
      name: "a rate-limit cooldown",
      usage: {
        cooldownUntil: Date.now() + 60 * 60_000,
        cooldownReason: "rate_limit",
        lastRateLimitAt: Date.now(),
      },
      rateLimitResetAt: undefined,
    },
    {
      // Shape the Codex harness records from its usage-limit windows.
      name: "a Codex usage-limit block",
      usage: {
        blockedUntil,
        blockedReason: "subscription_limit",
        blockedSource: "codex_rate_limits",
        lastRateLimitAt: Date.now(),
      },
      rateLimitResetAt: blockedUntil,
    },
  ] satisfies Array<{
    name: string;
    usage: NonNullable<AuthProfileStore["usageStats"]>[string];
    rateLimitResetAt: number | undefined;
  }>)(
    "reports $name on the only harness profile as rate_limit with its reset (#206434)",
    async ({ usage, rateLimitResetAt }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() => {
          throw new Error("unexpected network request");
        }),
      );
      setRuntimeAuthProfileStoreSnapshot(
        {
          version: 1,
          profiles: {
            "openai:subscription": { type: "token", provider: "openai", token: "fixture-token" },
          },
          usageStats: { "openai:subscription": usage },
        } satisfies AuthProfileStore,
        preparedModelRuntime.agentDir,
      );
      const runId = "cooldown-rate-limit";
      const preparing = withPluginRuntimeGenerationScope(preparedModelRuntime, () =>
        prepareEmbeddedRunRuntime({
          assertCurrent: () => {},
          runParams: {
            runId,
            admittedRunContext: createTestAdmittedRunContext(runId),
            sessionId: "cooldown-session",
            sessionKey: "agent:main:cooldown-session",
            agentId: "main",
            prompt: "Reply briefly.",
            workspaceDir: root,
            timeoutMs: 5_000,
            config: preparedModelRuntime.config,
            thinkLevel: "off",
            authProfileId: "openai:subscription",
            authProfileIdSource: "user",
            allowTransientCooldownProbe: true,
          },
          provider: "openai",
          modelId: MODEL_ID,
          agentDir: preparedModelRuntime.agentDir,
          workspaceDir: root,
          globalLane: "test",
          hookRunner: undefined,
          hookContext: { sessionId: "cooldown-session", workspaceDir: root },
          markStartupStage: () => {},
          notifyExecutionPhase: () => {},
          fallbackConfigured: false,
          preparedModelRuntime,
        }),
      );
      await expect(preparing).rejects.toMatchObject({
        name: "FailoverError",
        reason: "rate_limit",
        rateLimitResetAt,
      });
    },
  );

  it.each([
    ["platform", "off"],
    ["subscription", "low"],
  ] as const)(
    "sends the embedded %s route its supported level for off",
    async (route, expected) => {
      selectedHarness.id = "openclaw";
      vi.stubGlobal(
        "fetch",
        vi.fn(() => {
          throw new Error("unexpected network request");
        }),
      );
      const runId = `embedded-${route}`;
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
        expect(runtime.snapshot().thinkLevel).toBe(expected);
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
      // Catalog projection is covered by model-resolution-consistency.test.ts;
      // this boundary proves that runtime auth selection owns disablement.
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
          runtime.setThinkLevel("medium");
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
