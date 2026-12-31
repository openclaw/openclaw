import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import path from "node:path";
import { APIError } from "openai";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAgentReasoningOption } from "../../../../packages/agent-core/src/reasoning.js";
import { getAiTransportHost, runWithAiTransportHost } from "../../../../packages/ai/src/host.js";
import { createOpenAIResponsesTransportStreamFn } from "../../../../packages/ai/src/transports/openai-responses-client.js";
import type { OpenClawConfig } from "../../../config/config.js";
import { setCurrentPluginMetadataSnapshot } from "../../../plugins/current-plugin-metadata.test-support.js";
import { loadPluginManifest } from "../../../plugins/manifest.js";
import { clearPluginMetadataLifecycleCaches } from "../../../plugins/plugin-metadata-lifecycle.js";
import { createPluginMetadataSnapshotFixture } from "../../../plugins/plugin-metadata.test-support.js";
import * as providerRuntime from "../../../plugins/provider-runtime.js";
import { readAccountReasoningEfforts } from "../../../plugins/provider-thinking-attempt.js";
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
import { registerSingleProviderPlugin } from "../../../test-utils/plugin-registration.js";
import { createTestAdmittedRunContext } from "../../admitted-run-context.test-support.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  type AuthProfileStore,
} from "../../auth-profiles.js";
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
import { resolveNativeWebSearchRoute } from "../../native-web-search.js";
import type { PreparedModelRuntimeSnapshot } from "../../prepared-model-runtime.js";
import { swapSecretSentinelsForEgress } from "../../provider-transport-secret-egress.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { makeEmbeddedRunnerAttempt } from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { createEmptyPreparedModelRuntimeFixture } from "../model.fixture.test-support.js";
import { createEmptyAgentDiscoveryStores } from "../model.js";
import { createRunEntryCandidatePlanner } from "../run-entry-runtime.js";
import { resolveEmbeddedAgentApiKey } from "../stream-resolution.js";
import { prepareEmbeddedThinking } from "../utils.js";
import { handleEmbeddedAssistantFailure } from "./assistant-failure.js";
import { makeAssistantFailureInput } from "./assistant-failure.test-support.js";
import { resolveAttemptDispatchApiKey } from "./auth-store.js";
import { RUNTIME_AUTH_REFRESH_MIN_DELAY_MS } from "./helpers.js";
import * as modelHarness from "./model-harness.js";
import { createModelOwnershipFixture } from "./model-setup.ownership.test-support.js";
import { handleEmbeddedPromptFailure } from "./prompt-failure.js";
import { prepareEmbeddedRunRuntime } from "./runtime.js";
import type { NativeAwareEmbeddedRunAttemptParams } from "./types.js";

vi.mock("../../model-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../model-auth.js")>()),
  getApiKeyForModelCore: async ({ profileId }: { profileId: string }) =>
    ({
      apiKey: profileId?.startsWith("github-copilot:")
        ? `fixture-${profileId.split(":")[1]}`
        : "fixture-key",
      mode:
        profileId === "openai:subscription" || profileId?.startsWith("github-copilot:")
          ? "token"
          : "api-key",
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

  it("honors the active Copilot account for provider-requested reasoning retries", async () => {
    const providerId = "github-copilot";
    const models = {
      low: { id: "gpt-5.6-sol", reported: [" NONE ", "LoW"] },
      medium: { id: "gpt-5.6-luna", reported: ["none", "medium"] },
      both: { id: "gpt-5.6-order-fixture", reported: ["none", "low", "medium"] },
    };
    const baseUrl = "https://api.individual.githubcopilot.com";
    const first = { profileId: "github-copilot:first", token: "fixture-first" };
    const second = { profileId: "github-copilot:second", token: "fixture-second" };
    const rotatedEfforts = ["none", "medium"];
    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        [first.profileId]: { type: "token", provider: providerId, token: first.token },
        [second.profileId]: { type: "token", provider: providerId, token: second.token },
      },
    } satisfies AuthProfileStore);
    const facade = await loadBundledPluginFacade<{
      default: Parameters<typeof registerSingleProviderPlugin>[0];
    }>({ pluginId: providerId, artifactBasename: "index.js" });
    const provider = await registerSingleProviderPlugin(facade.default);
    assert(provider.resolveDynamicModel);
    using resolveDynamicModel = vi.spyOn(provider, "resolveDynamicModel");
    const pluginDir = path.resolve("extensions/github-copilot");
    const loaded = loadPluginManifest(pluginDir);
    assert(loaded.ok);
    const metadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: [{ ...loaded.manifest, origin: "bundled", rootDir: pluginDir }],
    });
    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.providers.push({ pluginId: providerId, source: pluginDir, provider });
    const configuredEfforts = ["none", "low", "medium"];
    const config: OpenClawConfig = {
      auth: { order: { [providerId]: [first.profileId, second.profileId] } },
      models: {
        providers: {
          [providerId]: {
            baseUrl,
            api: "openai-responses",
            models: Object.values(models).map(({ id }) => ({
              id,
              name: "Copilot fixture",
              reasoning: true,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              maxTokens: 8_192,
              compat: { supportedReasoningEfforts: configuredEfforts },
            })),
          },
        },
      },
    };
    setCurrentPluginMetadataSnapshot(metadataSnapshot, { config, workspaceDir: root });
    setActivePluginRegistry(pluginRegistry, "copilot-retry", "default", root);
    expect(
      resolveNativeWebSearchRoute({
        config,
        modelProvider: providerId,
        modelId: models.low.id,
        modelApi: "openai-responses",
        modelBaseUrl: baseUrl,
        pluginMetadataSnapshot: metadataSnapshot,
      }),
    ).toEqual({ kind: "managed" });
    const copilotRuntime = {
      ...createEmptyPreparedModelRuntimeFixture({
        agentDir: state.agentDir(),
        config,
        metadataSnapshot,
        createStores: createEmptyAgentDiscoveryStores,
      }),
      workspaceDir: root,
      pluginRegistry,
    };
    const discoveryFetch = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      const bearer = request.headers.get("authorization");
      expect([`Bearer ${first.token}`, `Bearer ${second.token}`]).toContain(bearer);
      if (request.url === "https://api.github.com/copilot_internal/user") {
        return Response.json({ endpoints: { api: baseUrl } });
      }
      expect(request.url).toBe(`${baseUrl}/models`);
      return Response.json({
        data: Object.values(models).map(({ id, reported }) => ({
          id,
          object: "model",
          supported_endpoints: ["/responses"],
          policy: { state: "enabled" },
          model_picker_enabled: true,
          capabilities: {
            type: "chat",
            supports: {
              tool_calls: true,
              streaming: true,
              reasoning_effort:
                id === models.low.id && bearer === `Bearer ${second.token}`
                  ? rotatedEfforts
                  : reported,
            },
            limits: { max_context_window_tokens: 200_000, max_output_tokens: 8_192 },
          },
        })),
      });
    });
    using guardedFetch = vi
      .spyOn(ssrfRuntime, "fetchWithSsrFGuard")
      .mockImplementation(async ({ url, init }) => ({
        response: await discoveryFetch(url, init),
        finalUrl: url,
        release: async () => {},
      }));
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", discoveryFetch);
    const requests: { body: unknown; authorization?: string; method?: string }[] = [];
    let rejectionMessage: string | undefined;
    const server = createServer((request, response) => {
      request.setEncoding("utf8");
      let body = "";
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        requests.push({
          body: JSON.parse(body),
          authorization: request.headers.authorization,
          method: request.method,
        });
        const message = rejectionMessage;
        rejectionMessage = undefined;
        if (message) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              error: {
                type: "invalid_request_error",
                param: "reasoning_effort",
                message,
              },
            }),
          );
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`data: ${JSON.stringify({
          type: "response.completed",
          response: {
            status: "completed",
            output: [],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        })}

`);
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address !== "string");
    const loopbackUrl = `http://127.0.0.1:${address.port}/responses`;
    const stream = createOpenAIResponsesTransportStreamFn();
    let sdkError: APIError | undefined;
    const previousHarness = selectedHarness.id;
    selectedHarness.id = "openclaw";
    const fetchLoopback: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe(`${baseUrl}/responses`);
      const egress = swapSecretSentinelsForEgress({ url: request.url, headers: request.headers });
      const response = await realFetch(loopbackUrl, {
        method: request.method,
        headers: egress.headers ?? request.headers,
        body: await request.text(),
        signal: request.signal,
      });
      if (!response.ok) {
        sdkError = APIError.generate(
          response.status,
          await response.clone().json(),
          undefined,
          response.headers,
        );
      }
      return response;
    };
    const modelsContext = { agentDir: copilotRuntime.agentDir, config, workspaceDir: root };
    const cases = [
      { model: "low", offer: "medium", mandatory: true },
      { model: "low", offer: "low", mandatory: true, expected: "low" },
      { model: "low", offer: "medium, low", mandatory: false, expected: "low" },
      { model: "low", offer: "low, medium", mandatory: false, expected: "low" },
      { model: "both", offer: "medium, low", mandatory: false, expected: "medium" },
      { model: "both", offer: "low, medium", mandatory: false, expected: "low" },
      { model: "medium", offer: "low, medium", mandatory: true, expected: "medium" },
    ] as const;
    try {
      for (const caller of ["assistant", "prompt"] as const) {
        for (const [index, scenario] of cases.entries()) {
          const { offer, mandatory } = scenario;
          const expected = "expected" in scenario ? scenario.expected : undefined;
          const { id: modelId, reported } = models[scenario.model];
          const runId = `copilot-retry-${caller}-${index}`;
          const runParams = {
            runId,
            admittedRunContext: createTestAdmittedRunContext(runId),
            sessionId: runId,
            sessionFile: state.path(`${runId}.jsonl`),
            workspaceDir: root,
            prompt: "Reply briefly.",
            timeoutMs: 5_000,
            config,
            authProfileId: first.profileId,
            authProfileIdSource: "auto" as const,
            requestedThinkLevel: "off" as const,
            thinkLevel: "off" as const,
            thinkingExplicit: true,
          };
          const runtime = await withPluginRuntimeGenerationScope(copilotRuntime, () =>
            prepareEmbeddedRunRuntime({
              ...modelsContext,
              assertCurrent: () => {},
              runParams,
              provider: providerId,
              modelId,
              globalLane: "test",
              hookRunner: undefined,
              hookContext: { sessionId: runId, workspaceDir: root },
              markStartupStage: () => {},
              notifyExecutionPhase: () => {},
              fallbackConfigured: false,
              preparedModelRuntime: copilotRuntime,
            }),
          );
          const exercise = async (
            credential: typeof first,
            observedEfforts: readonly string[],
            expectedEffort: "low" | "medium" | undefined,
          ) => {
            const testCase = `${caller} ${mandatory ? "mandatory" : "ordinary"} ${credential.profileId} ${scenario.model}: ${offer}`;
            const selected = runtime.snapshot();
            expect(selected.lastProfileId).toBe(credential.profileId);
            expect(selected.effectiveModel).toMatchObject({
              id: modelId,
              baseUrl,
              compat: { supportedReasoningEfforts: configuredEfforts },
            });
            expect
              .soft(readAccountReasoningEfforts(selected.effectiveModel), testCase)
              .toEqual(observedEfforts.map((effort) => effort.trim().toLowerCase()));
            expect(selected.effectiveModel).not.toHaveProperty("accountReasoningEfforts");
            expect(selected.canRetryThinkingLevel("medium")).toBe(true);
            const send = async () => {
              const attempt = runtime.snapshot();
              const model = attempt.effectiveModel;
              const selectedKey = await resolveEmbeddedAgentApiKey({
                provider: model.provider,
                resolvedApiKey: resolveAttemptDispatchApiKey(attempt),
                authStorage: runtime.authStorage,
              });
              const thinking = prepareEmbeddedThinking(
                attempt.thinkLevel,
                attempt.projectThinkingLevel ?? model,
              );
              return runWithAiTransportHost(
                { ...getAiTransportHost(), buildModelFetch: () => fetchLoopback },
                async () =>
                  (
                    await stream(
                      model,
                      {
                        messages: [{ role: "user", content: "Reply briefly.", timestamp: 1 }],
                      },
                      {
                        apiKey: selectedKey,
                        transport: "sse",
                        reasoning: resolveAgentReasoningOption(
                          model,
                          thinking.agentCoreThinkingLevel,
                        ),
                      },
                    )
                  ).result(),
              );
            };
            const baseline = requests.length;
            const rejection = mandatory
              ? "Reasoning is mandatory for this endpoint."
              : "Unsupported value for reasoning_effort.";
            rejectionMessage = `${rejection} Supported values are: ${offer}.`;
            sdkError = undefined;
            selected.attemptedThinking.add("off");
            const failed = await send();
            expect(failed.stopReason).toBe("error");
            assert(sdkError);
            const fixture = makeAssistantFailureInput(failed, { fallbackConfigured: false });
            const shared = {
              runInput: { ...fixture.runInput, runParams },
              runtime: selected,
              preparedRuntime: runtime,
              getThinkLevel: () => runtime.snapshot().thinkLevel,
            };
            const recover = () =>
              caller === "assistant"
                ? handleEmbeddedAssistantFailure({ ...fixture, ...shared })
                : handleEmbeddedPromptFailure({
                    ...shared,
                    runInput: { ...shared.runInput, globalLane: "test", startedAtMs: Date.now() },
                    normalizedAttempt: {
                      attempt: fixture.normalizedAttempt.attempt,
                      activeErrorContext: fixture.normalizedAttempt.activeErrorContext,
                      sessionIdUsed: runId,
                      resolveReplayInvalidForAttempt: () => false,
                      setTerminalLifecycleMeta: () => {},
                    },
                    terminal: {
                      promptError: sdkError,
                      promptErrorSource: "prompt",
                      aborted: false,
                      externalAbort: false,
                      timedOutByRunBudget: false,
                    },
                    failover: fixture.failover,
                    suspensionSessionId: runId,
                    runtimeAuthRetry: false,
                    buildErrorAgentMeta: () => ({
                      sessionId: runId,
                      provider: providerId,
                      model: modelId,
                    }),
                    previousRetryFailoverReason: null,
                    traceAttempts: [],
                  });
            const decision = await recover().then(
              (outcome) => ({ outcome, error: undefined }),
              (error: unknown) => ({ outcome: undefined, error }),
            );
            if (decision.outcome?.action === "retry") {
              runtime.setThinkLevel(decision.outcome.thinkLevel, selected);
              expect((await send()).stopReason).toBe("stop");
            }
            expect.soft(requests.slice(baseline), testCase).toEqual(
              (expectedEffort ? ["none", expectedEffort] : ["none"]).map((effort) => ({
                body: expect.objectContaining({ reasoning: expect.objectContaining({ effort }) }),
                authorization: `Bearer ${credential.token}`,
                method: "POST",
              })),
            );
            if (expectedEffort) {
              expect.soft(decision.error, testCase).toBeUndefined();
              expect.soft(decision.outcome?.action, testCase).toBe("retry");
              if (decision.outcome?.action === "retry") {
                expect(runtime.snapshot().thinkLevel).toBe(decision.outcome.thinkLevel);
              }
            } else {
              expect(decision.outcome).toBeUndefined();
              expect(runtime.snapshot().thinkLevel).toBe("off");
              expect(decision.error).toMatchObject(
                caller === "assistant"
                  ? { status: 400, reason: "format", rawError: expect.stringContaining("medium") }
                  : { status: 400, message: expect.stringContaining("medium") },
              );
            }
            return selected;
          };
          try {
            const initial = await exercise(first, reported, expected);
            if (scenario.model === "low" && offer === "medium") {
              const sharedRegistry = runtime.modelRegistry;
              expect(
                await withPluginRuntimeGenerationScope(copilotRuntime, () =>
                  runtime.advanceAttemptAuthProfile(),
                ),
              ).toBe(true);
              expect(runtime.modelRegistry).toBe(sharedRegistry);
              const rotated = runtime.snapshot();
              expect(rotated.attemptedThinking).not.toBe(initial.attemptedThinking);
              expect(rotated.attemptedThinking.size).toBe(0);
              expect(readAccountReasoningEfforts(initial.effectiveModel)).toEqual(["none", "low"]);
              await exercise(second, rotatedEfforts, "medium");
              for (const [credential, expectedEfforts] of [
                [first, ["none", "low"]],
                [second, rotatedEfforts],
              ] as const) {
                const context = resolveDynamicModel.mock.calls.findLast(
                  ([call]) =>
                    call.modelRegistry === sharedRegistry &&
                    call.modelId === modelId &&
                    call.authProfileId === credential.profileId,
                )?.[0];
                assert(context);
                const cachedModel = withPluginRuntimeGenerationScope(copilotRuntime, () =>
                  providerRuntime.runProviderDynamicModel({
                    provider: providerId,
                    config,
                    workspaceDir: root,
                    context,
                  }),
                );
                assert(cachedModel);
                expect
                  .soft(readAccountReasoningEfforts(cachedModel), credential.profileId)
                  .toEqual(expectedEfforts);
              }
            }
          } finally {
            runtime.stopRuntimeAuthRefreshTimer();
          }
        }
      }
      const discoveryBearers = guardedFetch.mock.calls
        .filter(([request]) => request.url === `${baseUrl}/models`)
        .map(([request]) => new Headers(request.init?.headers).get("authorization"));
      expect(discoveryBearers).toEqual(
        expect.arrayContaining([`Bearer ${first.token}`, `Bearer ${second.token}`]),
      );
    } finally {
      selectedHarness.id = previousHarness;
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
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
