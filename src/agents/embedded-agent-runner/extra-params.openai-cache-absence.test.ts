import { hash } from "node:crypto";
import { prepareModelRequestBody } from "@openclaw/ai/internal/model-request-body";
import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOpenAIResponsesParams } from "../../../packages/ai/src/transports/openai-responses-params-internal.js";
import { bindStreamLlmRuntime } from "../../llm/model-runtime-binding.js";
import {
  attachModelProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../plugins/provider-hook-runtime.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { buildAgentRuntimePlan } from "../runtime-plan/build.js";
import type { StreamFn } from "../runtime/index.js";
import {
  createAssistant,
  createAssistantResultStream,
  createAutoCompactionSettings,
  testModel,
} from "../sessions/agent-session-loop-correctness.test-support.js";
import type { ProviderPromptState } from "./provider-prompt-state.js";
import { prepareEmbeddedAttemptTransport } from "./run/attempt-stream-settle.js";

const { createFixture } = await vi.hoisted(
  async () => await import("./run/attempt-execution-phase.test-support.js"),
);
const direct = "https://api.openai.com/v1";
const proxy = "https://proxy.invalid/v1";
const optedIn = { supportsPromptCacheKey: true, supportsLongCacheRetention: true };

const gpt5 = { modelId: "gpt-5.4", profileId: "openclaw/openai-gpt-5" };
const gpt6 = { modelId: "gpt-6", profileId: "openclaw/openai" };
const routes = [
  { ...gpt5, baseUrl: direct, compat: undefined, promptCacheKey: "cache-key", key: "cache-key" },
  { ...gpt6, baseUrl: direct, compat: undefined, promptCacheKey: undefined, key: "session" },
  { ...gpt5, baseUrl: proxy, compat: undefined, promptCacheKey: "cache-key", key: undefined },
  { ...gpt6, baseUrl: proxy, compat: optedIn, promptCacheKey: "cache-key", key: "cache-key" },
];

afterEach(() => vi.unstubAllEnvs());

describe("built-in OpenAI profiles leave cache retention to the transport", () => {
  it.each(routes)("preserves omission for $modelId at $baseUrl", async (row) => {
    const { modelId, profileId, baseUrl, compat, promptCacheKey, key } = row;
    vi.stubEnv("OPENCLAW_CACHE_RETENTION", undefined);
    await withOpenClawTestState({ label: "openai-cache-absence" }, async (state) => {
      const route = { provider: "openai", modelId, workspaceDir: state.workspaceDir };
      let request: unknown;
      const providerStream = vi.fn<StreamFn>(async (model, context, options) => {
        const encode = prepareModelRequestBody(options);
        const payload = buildOpenAIResponsesParams(model, context, options);
        expect(payload.store).toBe(false);
        const patched = await options?.onPayload?.(payload, model);
        const { body } = await encode(patched === undefined ? payload : patched);
        request = JSON.parse(new TextDecoder().decode(body));
        return createAssistantResultStream(createAssistant(model, "ok"));
      });
      const handle: ProviderRuntimePluginHandle = {
        ...route,
        plugin: {
          id: route.provider,
          label: "OpenAI",
          auth: [],
          createStreamFn: () => providerStream,
        },
      };
      const model = attachModelProviderRuntimePluginHandle(
        { ...testModel, id: modelId, provider: route.provider, baseUrl, compat },
        handle,
      );
      const plan = buildAgentRuntimePlan({
        ...route,
        config: {},
        model,
        providerRuntimeHandle: { ...handle, modelId, prepared: true },
      });
      const resolved = plan.modelProfile?.resolved;
      expect(resolved?.profileId).toBe(profileId);
      expect(resolved?.origins["/behavior/chat/defaults/tools/parallelCalls"]?.profileId).toBe(
        profileId,
      );
      expect(resolved?.common?.behavior?.chat?.defaults).not.toHaveProperty("cache.retention");
      expect(resolved?.origins).not.toHaveProperty("/behavior/chat/defaults/cache/retention");
      expect(plan.transport).toHaveProperty("resolveCachePreference", expect.any(Function));
      expect(plan.transport.resolveCachePreference?.({ ...route, model })).toBeUndefined();

      const { input } = await createFixture({ exerciseTerminalMerges: false });
      Object.assign(input.attempt, {
        ...route,
        config: {},
        model,
        resolvedApiKey: "fixture-key",
        promptCacheKey,
        runtimePlan: plan,
      });
      const session = input.prepared.sessionRuntime.agentSession.activeSession;
      bindStreamLlmRuntime(session.agent.streamFn!, defaultLlmRuntime);
      const promptState: ProviderPromptState = {};
      const transport = await prepareEmbeddedAttemptTransport({
        attempt: input.attempt,
        session,
        settingsManager: createAutoCompactionSettings(),
        providerThinkingLevel: undefined,
        sessionAgentId: "main",
        workspaceDir: state.workspaceDir,
        workspaceOnly: true,
        agentDir: state.agentDir(),
        abortSignal: input.runAbortController.signal,
        getProviderRuntimeHandle: () => handle,
        sandboxSessionKey: "agent:main:main",
        codeModeControlsEnabled: false,
        preparedRequesterPolicy: undefined,
        providerPromptState: { state: promptState, effectiveContextTokenBudget: 32_768 },
      });
      expect(transport.effectivePromptCacheRetention).toBeUndefined();
      expect(transport.effectiveExtraParams).toMatchObject({
        parallel_tool_calls: true,
        text_verbosity: "low",
      });
      const context = { messages: [] };
      const stream = await session.agent.streamFn!(model, context, { sessionId: "session" });
      expect((await stream.result()).stopReason).toBe("stop");
      expect(providerStream).toHaveBeenCalledOnce();
      const forwarded = providerStream.mock.calls[0]?.[2];
      for (const field of ["cacheRetention", "cacheRetentionDefault", "promptCacheTtl"]) {
        expect(transport.effectiveExtraParams).not.toHaveProperty(field);
        expect(forwarded).not.toHaveProperty(field);
        expect(request).not.toHaveProperty(field);
      }
      expect(request).toMatchObject({
        model: modelId,
        parallel_tool_calls: true,
        store: baseUrl === direct,
      });
      if (key) {
        expect(request).toHaveProperty("prompt_cache_key", key);
      } else {
        expect(request).not.toHaveProperty("prompt_cache_key");
      }
      const trace = promptState.lastAttempt;
      expect(trace?.wire?.cacheKeyPresent).toBe(key !== undefined);
      expect(trace?.wire?.cacheKeyHash).toBe(
        key && hash("sha256", JSON.stringify(key)).slice(0, 16),
      );
      for (const field of ["prompt_cache_options", "prompt_cache_retention"]) {
        expect(request).not.toHaveProperty(field);
        expect(trace?.cachePrefix?.parameters.fields).not.toHaveProperty(field);
      }
    });
  });
});
