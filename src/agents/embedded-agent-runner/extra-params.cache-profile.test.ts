import { buildOpenAICompletionsParams } from "@openclaw/ai/transports";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpenAIResponsesParams } from "../../../packages/ai/src/transports/openai-responses-params-internal.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CacheRetention, Model } from "../../llm/types.js";
import { createAssistantMessageEventStream } from "../../llm/utils/event-stream.js";
import {
  attachModelProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../plugins/provider-hook-runtime.js";
import type { ProviderPlugin } from "../../plugins/types.js";
import { prepareOpenClawModelProfiles } from "../model-profile.js";
import type { PreparedModelProfile } from "../model-profile.types.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import {
  applyExtraParamsToAgent,
  resolveExtraParams,
  resolvePreparedExtraParams,
} from "./extra-params.js";
import { parseCacheRetention } from "./prompt-cache-retention.js";

const openaiModel = makeProviderModelFixture({
  id: "fixture-model",
  provider: "openai",
  api: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
});

function cacheProfile(retention?: CacheRetention, runtime = "embedded"): PreparedModelProfile {
  return prepareOpenClawModelProfiles(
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
                chat: { defaults: { cache: retention === undefined ? {} : { retention } } },
              },
            },
          },
        },
      ],
      bindings: [],
    },
    { fallbackProfileId: "fixture/cache" },
  )({ providerId: "openai", canonicalModelId: "fixture-model", runtime, task: "chat" });
}

function prepare(
  params: {
    retention?: CacheRetention;
    model?: Model;
    modelProfile?: PreparedModelProfile;
    cfg?: OpenClawConfig;
    override?: Record<string, unknown>;
    plugin?: Partial<ProviderPlugin>;
  } = {},
) {
  const model = params.model ?? openaiModel;
  const cfg = params.cfg ?? {};
  const handle: ProviderRuntimePluginHandle = {
    provider: model.provider,
    modelId: model.id,
    config: cfg,
    plugin: { id: model.provider, label: "Cache fixture", auth: [], ...params.plugin },
  };
  const prepared = resolvePreparedExtraParams({
    cfg,
    provider: model.provider,
    modelId: model.id,
    agentId: "worker",
    model,
    providerRuntimeHandle: handle,
    modelProfile: Object.hasOwn(params, "modelProfile")
      ? params.modelProfile
      : cacheProfile(params.retention),
    profilePolicy: undefined,
    extraParamsOverride: params.override,
  });
  return { prepared, handle, model };
}

beforeEach(() => vi.stubEnv("OPENCLAW_CACHE_RETENTION", undefined));
afterEach(() => vi.unstubAllEnvs());

describe("post-review cache origin", () => {
  it.each(["prepared", "call"] as const)(
    "preserves an explicit %s Responses TTL above profile none",
    async (source) => {
      const model = makeProviderModelFixture({ ...openaiModel, id: "gpt-6.1-sol" });
      const { prepared, handle } = prepare({
        model,
        retention: "none",
        override: source === "prepared" ? { promptCacheTtl: "12h" } : undefined,
      });
      const requests: Array<ReturnType<typeof buildOpenAIResponsesParams>> = [];
      const base: StreamFn = (callModel, context, options) => {
        requests.push(buildOpenAIResponsesParams(callModel, context, options));
        return createAssistantMessageEventStream();
      };
      const agent: { streamFn: StreamFn } = { streamFn: base };
      const attached = attachModelProviderRuntimePluginHandle(model, handle);
      applyExtraParamsToAgent(
        agent,
        handle.config,
        model.provider,
        model.id,
        undefined,
        undefined,
        undefined,
        undefined,
        attached,
        undefined,
        undefined,
        { preparedExtraParams: prepared },
      );
      await agent.streamFn(
        attached,
        { messages: [] },
        source === "call" ? { promptCacheTtl: "12h" } : undefined,
      );
      expect(requests[0]?.prompt_cache_options).toEqual({ ttl: "12h" });
    },
  );

  it("keeps an explicitly disabled cache above an explicit TTL", () => {
    const model = makeProviderModelFixture({ ...openaiModel, id: "gpt-6.1-sol" });
    const options = { cacheRetention: "none" as const, promptCacheTtl: "12h" as const };
    const request = buildOpenAIResponsesParams(model, { messages: [] }, options);
    expect(request.prompt_cache_options).toBeUndefined();
  });

  it("keeps an existing explicit TTL without a profile", () => {
    const model = makeProviderModelFixture({ ...openaiModel, id: "gpt-6.1-sol" });
    const request = buildOpenAIResponsesParams(model, { messages: [] }, { promptCacheTtl: "12h" });
    expect(request.prompt_cache_options).toEqual({ ttl: "12h" });
  });

  it("does not opt a dual-capability proxy into one-hour markers", () => {
    const model = makeProviderModelFixture({
      ...openaiModel,
      api: "openai-completions",
      provider: "fixture",
      baseUrl: "https://custom.invalid/v1",
      compat: {
        supportsPromptCacheKey: true,
        cacheControlFormat: "anthropic",
        supportsLongCacheRetention: true,
      },
    });
    const context = { messages: [], systemPrompt: "Fixture system prompt" };
    const baseline = buildOpenAICompletionsParams(model, context, {});
    const projected = buildOpenAICompletionsParams(model, context, {
      cacheRetention: parseCacheRetention(
        prepare({ model, retention: "long" }).prepared.cacheRetention,
      ),
    });
    expect(baseline.messages).toEqual(expect.any(Array));
    expect(JSON.stringify(baseline.messages)).toContain('"type":"ephemeral"');
    expect(JSON.stringify(baseline.messages)).not.toContain('"ttl":"1h"');
    expect(projected.messages).toEqual(baseline.messages);
  });

  it("retains explicit long markers on a dual-capability proxy", () => {
    const model = makeProviderModelFixture({
      ...openaiModel,
      api: "openai-completions",
      provider: "fixture",
      baseUrl: "https://custom.invalid/v1",
      compat: {
        supportsPromptCacheKey: true,
        cacheControlFormat: "anthropic",
        supportsLongCacheRetention: true,
      },
    });
    const request = buildOpenAICompletionsParams(
      model,
      { messages: [], systemPrompt: "Fixture system prompt" },
      { cacheRetention: "long" },
    );
    expect(JSON.stringify(request.messages)).toContain('"ttl":"1h"');
  });
});

describe("typed cache profile preference", () => {
  it.each(["none", "short", "long"] as const)(
    "exposes %s without flattening it into explicit parameters",
    (retention) => {
      let observed: CacheRetention | undefined;
      const result = resolveExtraParams({
        cfg: {},
        provider: "openai",
        modelId: "fixture-model",
        modelProfile: cacheProfile(retention),
        profilePolicy: {
          prepareModelProfileExtraParams({ defaults, extraParams }) {
            observed = defaults?.cache?.retention;
            return extraParams;
          },
        },
      });
      expect(observed).toBe(retention);
      expect(result).toBeUndefined();
    },
  );
  it("keeps explicit configuration separate from the profile preference", () => {
    let observed: CacheRetention | undefined;
    const result = resolveExtraParams({
      cfg: { agents: { defaults: { params: { cacheRetention: "none" } } } },
      provider: "openai",
      modelId: "fixture-model",
      modelProfile: cacheProfile("long"),
      profilePolicy: {
        prepareModelProfileExtraParams({ defaults, extraParams }) {
          observed = defaults?.cache?.retention;
          return extraParams;
        },
      },
    });
    expect(observed).toBe("long");
    expect(result).toEqual({ cacheRetention: "none" });
  });
  it("preserves absent preferences", () => {
    let observed: CacheRetention | undefined;
    const result = resolveExtraParams({
      cfg: {},
      provider: "openai",
      modelId: "fixture-model",
      modelProfile: cacheProfile(),
      profilePolicy: {
        prepareModelProfileExtraParams({ defaults, extraParams }) {
          observed = defaults?.cache?.retention;
          return extraParams;
        },
      },
    });
    expect(observed).toBeUndefined();
    expect(result).toBeUndefined();
  });
});
