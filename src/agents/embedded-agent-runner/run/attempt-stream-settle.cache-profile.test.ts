import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOpenAIResponsesParams } from "../../../../packages/ai/src/transports/openai-responses-params-internal.js";
import { bindStreamLlmRuntime } from "../../../llm/model-runtime-binding.js";
import type { StreamOptions } from "../../../llm/types.js";
import {
  attachModelProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../../plugins/provider-hook-runtime.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { prepareOpenClawModelProfiles } from "../../model-profile.js";
import { buildAgentRuntimePlan } from "../../runtime-plan/build.js";
import type { StreamFn } from "../../runtime/index.js";
import {
  createAssistant,
  createAssistantResultStream,
  createAutoCompactionSettings,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { AuthStorage } from "../../sessions/auth-storage.core.js";
import { createColdCheckpointRequest } from "../../sessions/compaction/checkpoint.js";
import { ModelRegistry } from "../../sessions/model-registry.core.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import { prepareCompactionSessionStream } from "../compaction-session-agent.js";
import { prepareEmbeddedAttemptTransport } from "./attempt-stream-settle.js";

const { createFixture } = await vi.hoisted(
  async () => await import("./attempt-execution-phase.test-support.js"),
);
afterEach(() => vi.unstubAllEnvs());

describe("attempt prepared cache preference", () => {
  it.each(
    (["matched", "aliased", "retargeted", "wire-only", "base-only", "absent"] as const).flatMap(
      (route) => (["none", "long"] as const).map((retention) => ({ route, retention })),
    ),
  )(
    "composes $route $retention preference without replacing the provider stream",
    async ({ route, retention }) => {
      vi.stubEnv("OPENCLAW_CACHE_RETENTION", undefined);
      await withOpenClawTestState({ label: "attempt-cache-preference" }, async (testState) => {
        const thinkingExplicit = retention === "long";
        let wrapperOptions: StreamOptions | undefined;
        let observed: StreamOptions | undefined;
        let request: ReturnType<typeof buildOpenAIResponsesParams> | undefined;
        const providerStream = vi.fn<StreamFn>((model, context, options) => {
          observed = options;
          request = buildOpenAIResponsesParams(model, context, options);
          return createAssistantResultStream(createAssistant(model, "ok"));
        });
        const handle: ProviderRuntimePluginHandle = {
          provider: "openai",
          plugin: {
            id: "openai",
            label: "Cache fixture",
            auth: [],
            createStreamFn: () => providerStream,
            wrapStreamFn:
              ({ streamFn }) =>
              (model, context, options) => {
                wrapperOptions = options;
                return streamFn!(model, context, options);
              },
          },
        };
        const selected = attachModelProviderRuntimePluginHandle(
          {
            ...testModel,
            id: "gpt-6.1-sol",
            provider: "openai",
            api: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
          },
          handle,
        );
        const canonicalModelId = route === "aliased" ? "gpt-6.1-canonical" : selected.id;
        const modelProfile = prepareOpenClawModelProfiles(
          {
            schemaVersion: 2,
            profiles: [
              {
                apiVersion: "agentprofiles.io/v2",
                kind: "AgentProfile",
                metadata: { namespace: "fixture", name: "cache" },
                spec: {
                  common: {
                    behavior: {
                      chat: {
                        defaults: { cache: route === "absent" ? {} : { retention } },
                      },
                    },
                  },
                },
              },
            ],
            bindings: [],
          },
          { fallbackProfileId: "fixture/cache" },
        )({
          providerId: selected.provider,
          canonicalModelId,
          wireModelId: selected.id,
          runtime: "embedded",
          task: "chat",
        });
        const plan = buildAgentRuntimePlan({
          provider: selected.provider,
          modelId: canonicalModelId,
          model: selected,
          config: {},
          workspaceDir: testState.workspaceDir,
          providerRuntimeHandle: {
            ...handle,
            modelId: canonicalModelId,
            workspaceDir: testState.workspaceDir,
            prepared: true,
          },
          modelProfile,
        });
        const model = attachModelProviderRuntimePluginHandle(
          {
            ...selected,
            ...(route === "retargeted" || route === "wire-only" ? { id: "gpt-6.1-terra" } : {}),
            ...(route === "base-only" ? { baseUrl: "https://proxy.invalid/v1" } : {}),
          },
          handle,
        );
        const fixture = await createFixture({ exerciseTerminalMerges: false });
        Object.assign(fixture.input.attempt, {
          config: {},
          model,
          modelId: route === "retargeted" ? model.id : canonicalModelId,
          provider: model.provider,
          resolvedApiKey: "fixture-key",
          thinkingExplicit,
          workspaceDir: testState.workspaceDir,
          runtimePlan: plan,
        });
        const session = fixture.input.prepared.sessionRuntime.agentSession.activeSession;
        bindStreamLlmRuntime(session.agent.streamFn!, defaultLlmRuntime);
        const transport = await prepareEmbeddedAttemptTransport({
          attempt: fixture.input.attempt,
          session,
          settingsManager: createAutoCompactionSettings(),
          providerThinkingLevel: undefined,
          sessionAgentId: "main",
          workspaceDir: testState.workspaceDir,
          workspaceOnly: true,
          agentDir: testState.agentDir(),
          abortSignal: fixture.input.runAbortController.signal,
          getProviderRuntimeHandle: () => handle,
          sandboxSessionKey: "agent:main:main",
          codeModeControlsEnabled: false,
          preparedRequesterPolicy: undefined,
          providerPromptState: { state: {}, effectiveContextTokenBudget: 32_768 },
        });
        await (
          await session.agent.streamFn!(model, { messages: [] }, { sessionId: "cache-session" })
        ).result();
        expect(providerStream).toHaveBeenCalledOnce();
        expect(wrapperOptions).toHaveProperty("openclawThinkingExplicit", thinkingExplicit);
        expect(observed).toHaveProperty("openclawThinkingExplicit", thinkingExplicit);
        expect(request).not.toHaveProperty("openclawThinkingExplicit");
        expect(transport.effectivePromptCacheRetention).toBeUndefined();
        expect(observed?.cacheRetention).toBeUndefined();
        expect(observed?.cacheRetentionDefault).toBe(
          route === "matched" || route === "aliased" ? retention : undefined,
        );
        expect(request?.prompt_cache_options).toEqual(
          retention === "long" && (route === "matched" || route === "aliased")
            ? { ttl: "30m" }
            : undefined,
        );

        const chatDefault = observed?.cacheRetentionDefault;
        const chatOptions = request?.prompt_cache_options;
        const authStorage = AuthStorage.inMemory({
          openai: { type: "api_key", key: "fixture-key" },
        });
        const cold = await prepareCompactionSessionStream(
          {
            effectiveModel: model,
            provider: model.provider,
            modelId: route === "retargeted" ? model.id : canonicalModelId,
            sessionAgentId: "main",
            effectiveWorkspace: testState.workspaceDir,
            agentDir: testState.agentDir(),
            contextTokenBudget: 32_768,
            runtimePlan: plan,
            authStorage,
            modelRegistry: ModelRegistry.inMemory(authStorage),
            resolvedMessageProvider: undefined,
            hasRuntimeAuthExchange: false,
            apiKeyInfo: { source: "fixture", mode: "api-key" },
            params: { sessionId: "cache-session", config: {} },
            trigger: route === "aliased" ? "overflow" : "manual",
          },
          SettingsManager.inMemory(),
          () => {},
          "off",
          providerStream,
        );
        const summarize = (options: StreamOptions) =>
          createColdCheckpointRequest({
            model,
            streamFn: cold.streamFn,
            systemPrompt: "Stable instructions",
            pathEntries: [],
            convertToLlm: (messages) => messages.filter((message) => message.role === "user"),
            options,
            promptTokens: 16_384,
          })("Summarize", new AbortController().signal);
        await summarize({});
        expect(providerStream).toHaveBeenCalledTimes(2);
        expect(observed?.cacheRetention).toBeUndefined();
        expect(observed?.cacheRetentionDefault).toBe(chatDefault);
        expect(request?.prompt_cache_options).toEqual(chatOptions);
        if (route === "matched" && retention === "long") {
          await summarize({ cacheRetention: "none" });
          expect(observed?.cacheRetention).toBe("none");
          expect(request?.prompt_cache_options).toBeUndefined();
        }
      });
    },
  );
});
